"""
台账地址自动匹配服务端
连接本地 PostgreSQL，利用 pg_trgm 模糊匹配房屋地址，返回 pfhouseid。
"""

import os
import re
import uuid
import threading
from datetime import datetime
from flask import Flask, request, jsonify
from flask_cors import CORS
import psycopg

# ============================================
# 数据库配置
# ============================================
DB_CONFIG = {
    'host': os.environ.get('DB_HOST', '127.0.0.1'),
    'port': int(os.environ.get('DB_PORT', 5432)),
    'dbname': os.environ.get('DB_NAME', 'postgres'),
    'user': os.environ.get('DB_USER', 'postgres'),
    'password': os.environ.get('DB_PASSWORD', '135086'),
}

TABLE_NAME = '北京市400万房屋底账'

# ============================================
# 地址相似度（行政区划前缀感知）
# ============================================
# 北京 16 区白名单（含密云县/延庆县旧称）。
# 只有开头命中白名单才剥离，"天通苑小区""和平里小区"这类地名不会被误吃。
BEIJING_DISTRICTS = (
    '东城区', '西城区', '朝阳区', '海淀区', '丰台区', '石景山区',
    '门头沟区', '房山区', '通州区', '顺义区', '昌平区', '大兴区',
    '怀柔区', '平谷区', '密云区', '延庆区', '密云县', '延庆县',
)
DISTRICT_RE = re.compile(r'^\s*(?:北京市)?(' + '|'.join(BEIJING_DISTRICTS) + r')')
ADMIN_PREFIX_RE = re.compile(r'^\s*(?:北京市)?(?:' + '|'.join(BEIJING_DISTRICTS) + r')?')

# SQL 侧剥离底账行政区划前缀的表达式（与 strip_admin_prefix 同规则）。
# 配合函数 GIN 索引使用，解决"台账不带区名、底账带区名"时
# 区名前缀把 SQL 召回相似度稀释到阈值以下的问题。
SQL_STRIP_ADRESS = (
    "regexp_replace(adress, '^\\s*(北京市)?(" + '|'.join(BEIJING_DISTRICTS) + ")?', '')"
)


def extract_district(address: str):
    """提取地址开头的区县名，没有则返回 None"""
    m = DISTRICT_RE.match(address or '')
    return m.group(1) if m else None


def strip_admin_prefix(address: str) -> str:
    """剥离地址开头的行政区划前缀（白名单方式，不会误伤小区名）"""
    return ADMIN_PREFIX_RE.sub('', (address or '').strip())


def _trigrams(s: str) -> set:
    """按 pg_trgm 规则生成 trigram 集合（前置两个空格、后置一个空格）"""
    padded = '  ' + s + ' '
    return {padded[i:i + 3] for i in range(len(padded) - 2)}


def trigram_similarity(a: str, b: str) -> float:
    """与 pg_trgm similarity() 等价的 Python 实现"""
    ta, tb = _trigrams(a), _trigrams(b)
    if not ta or not tb:
        return 0.0
    shared = len(ta & tb)
    return shared / (len(ta) + len(tb) - shared)


def smart_similarity(a: str, b: str, strip_db: bool = True) -> float:
    """综合相似度：原始比对与剥离行政区划前缀后的比对取较高分。
    两边都带区名且区名不同（如昌平 vs 朝阳）时不做剥离提分，避免跨区误判。
    strip_db=False 时只允许剥台账（a）侧前缀、不剥底账（b）侧前缀，
    对应前端"剥离底账区名前缀"未勾选的场景。"""
    sim = trigram_similarity(a, b)
    da, db = extract_district(a), extract_district(b)
    if da and db and da != db:
        return sim
    sa = strip_admin_prefix(a)
    sb = strip_admin_prefix(b) if strip_db else b
    if sa and sb and (sa != a or sb != b):
        sim = max(sim, trigram_similarity(sa, sb))
    return sim


def _number_overlap(a: str, b: str) -> int:
    """两条地址中相同数字串（楼号/幢号/门牌号）的个数。
    用于同分候选决胜：如台账"…南街35号—4"对底账"高井社区4幢平房"与
    "高井社区2幢平房"trigram 得分相同，按数字重合度应取"4幢"。"""
    return len(set(re.findall(r'\d+', a or '')) & set(re.findall(r'\d+', b or '')))

# ============================================
# Flask 应用
# ============================================
app = Flask(__name__)
CORS(app, resources={r"/api/*": {"origins": "*"}})

# 内存任务存储
# { task_id: { status, total, processed, matched, unmatched, results, error, created_at } }
tasks = {}
tasks_lock = threading.Lock()


def get_db_connection():
    """获取数据库连接"""
    return psycopg.connect(
        host=DB_CONFIG['host'],
        port=DB_CONFIG['port'],
        dbname=DB_CONFIG['dbname'],
        user=DB_CONFIG['user'],
        password=DB_CONFIG['password'],
        connect_timeout=10,
    )


def ensure_index():
    """确保 pg_trgm 扩展和 GIN 索引存在"""
    with get_db_connection() as conn:
        with conn.cursor() as cur:
            cur.execute("CREATE EXTENSION IF NOT EXISTS pg_trgm;")
            cur.execute(
                f'CREATE INDEX IF NOT EXISTS idx_address_trgm ON "{TABLE_NAME}" '
                f'USING GIN (adress gin_trgm_ops);'
            )
            # 剥区名前缀的函数索引（400 万行首次构建需要几分钟，仅需一次），
            # 支撑"台账不带区名、底账带区名"场景的召回
            cur.execute(
                f'CREATE INDEX IF NOT EXISTS idx_address_trgm_stripped ON "{TABLE_NAME}" '
                f'USING GIN (({SQL_STRIP_ADRESS}) gin_trgm_ops);'
            )
            # 函数索引建完后必须收集统计信息，否则规划器可能不走该索引（退化为全表扫描）
            cur.execute(f'ANALYZE "{TABLE_NAME}";')
            conn.commit()
    print('[数据库] pg_trgm 扩展与索引已就绪')


def run_match_task(task_id: str, addresses: list, strip_db_district: bool = False):
    """后台执行批量地址匹配。
    strip_db_district 对应前端"剥离底账区名前缀"开关（默认关）：
    开启后召回与打分都会剥掉底账地址开头的区名前缀，提高不带区名台账的召回。"""
    with tasks_lock:
        tasks[task_id]['status'] = 'running'

    try:
        with get_db_connection() as conn:
            with conn.cursor() as cur:
                for idx, item in enumerate(addresses):
                    address = item.get('address', '') or ''
                    result = {
                        'id': item.get('id'),
                        'address': address,
                        'matched': False,
                        'pfhouseid': None,
                        'matched_address': None,
                        'similarity': 0,
                    }

                    if address.strip():
                        # 预处理：剥掉台账地址开头的"xx区"前缀（白名单方式）。
                        # SQL 召回用 GIN 索引取回一批候选：
                        #   1) adress % 台账原文     —— 区名一致或双方都不带区名
                        #   2) adress % 台账剥前缀   —— 台账带区名、底账不带区名
                        #   3) 底账剥前缀 % 台账原文 —— 台账不带区名、底账带区名
                        #      （仅"剥离底账区名前缀"开关开启时启用，
                        #        走函数索引 idx_address_trgm_stripped）
                        # 再用 smart_similarity 在 Python 侧复算取最高分，
                        # 跨区（两边区名不同）时不做剥离提分，避免误判。
                        stripped = strip_admin_prefix(address)
                        if strip_db_district:
                            cur.execute(
                                f'SELECT * '
                                f'FROM "{TABLE_NAME}" '
                                f'WHERE adress %% %s OR adress %% %s OR {SQL_STRIP_ADRESS} %% %s '
                                f'ORDER BY GREATEST(similarity(adress, %s), '
                                f'similarity(adress, %s), '
                                f'similarity({SQL_STRIP_ADRESS}, %s)) DESC '
                                f'LIMIT 20;',
                                (address, stripped, address, address, stripped, address)
                            )
                        else:
                            cur.execute(
                                f'SELECT * '
                                f'FROM "{TABLE_NAME}" '
                                f'WHERE adress %% %s OR adress %% %s '
                                f'ORDER BY GREATEST(similarity(adress, %s), '
                                f'similarity(adress, %s)) DESC '
                                f'LIMIT 20;',
                                (address, stripped, address, stripped)
                            )
                        best_attributes = None
                        best_score = 0.0
                        for row in cur.fetchall():
                            attributes = {
                                d.name: row[i]
                                for i, d in enumerate(cur.description)
                            }
                            score = smart_similarity(
                                address, attributes.get('adress') or '',
                                strip_db=strip_db_district
                            )
                            # 同分时按门牌/幢号数字重合度决胜（如"南街35号—4"
                            # 对"高井社区4幢平房"与"2幢平房"同分，应取"4幢"）
                            if (best_attributes is None
                                    or score > best_score + 1e-9
                                    or (abs(score - best_score) <= 1e-9
                                        and _number_overlap(address, attributes.get('adress'))
                                            > _number_overlap(address, best_attributes.get('adress')))):
                                best_attributes = attributes
                                best_score = score
                        if best_attributes is not None:
                            result['matched'] = True
                            result['pfhouseid'] = best_attributes.get('pfhouseid')
                            result['matched_address'] = best_attributes.get('adress')
                            result['similarity'] = best_score
                            result['attributes'] = best_attributes

                    with tasks_lock:
                        tasks[task_id]['results'].append(result)
                        tasks[task_id]['processed'] = idx + 1
                        if result['matched']:
                            tasks[task_id]['matched'] += 1
                        else:
                            tasks[task_id]['unmatched'] += 1

        with tasks_lock:
            tasks[task_id]['status'] = 'completed'
    except Exception as e:
        with tasks_lock:
            tasks[task_id]['status'] = 'error'
            tasks[task_id]['error'] = str(e)
        print(f'[匹配任务 {task_id}] 失败: {e}')


@app.route('/api/health', methods=['GET'])
def health():
    """健康检查"""
    return jsonify({'status': 'ok', 'time': datetime.now().isoformat()})


@app.route('/api/match', methods=['POST'])
def start_match():
    """启动批量匹配任务"""
    data = request.get_json(force=True) or {}
    addresses = data.get('addresses', [])
    # 前端"剥离底账区名前缀"开关，默认不剥离
    strip_db_district = bool(data.get('strip_db_district', False))

    if not isinstance(addresses, list) or len(addresses) == 0:
        return jsonify({'error': 'addresses 不能为空数组'}), 400

    task_id = str(uuid.uuid4())
    with tasks_lock:
        tasks[task_id] = {
            'status': 'pending',
            'total': len(addresses),
            'processed': 0,
            'matched': 0,
            'unmatched': 0,
            'results': [],
            'error': None,
            'created_at': datetime.now().isoformat(),
        }

    thread = threading.Thread(target=run_match_task, args=(task_id, addresses, strip_db_district), daemon=True)
    thread.start()

    return jsonify({'task_id': task_id, 'total': len(addresses)})


@app.route('/api/match/<task_id>', methods=['GET'])
def get_match_status(task_id: str):
    """查询匹配任务进度与结果"""
    with tasks_lock:
        task = tasks.get(task_id)

    if not task:
        return jsonify({'error': '任务不存在'}), 404

    return jsonify({
        'task_id': task_id,
        'status': task['status'],
        'total': task['total'],
        'processed': task['processed'],
        'matched': task['matched'],
        'unmatched': task['unmatched'],
        'progress': round(task['processed'] / task['total'] * 100, 2) if task['total'] > 0 else 0,
        'error': task['error'],
        'results': task['results'],
    })


if __name__ == '__main__':
    print('[启动] 正在检查数据库索引...')
    try:
        ensure_index()
    except Exception as e:
        print(f'[警告] 数据库索引检查失败: {e}')
        print('[提示] 请确认 PostgreSQL 服务已启动且连接信息正确')

    print('[启动] 服务运行在 http://127.0.0.1:5000')
    app.run(host='127.0.0.1', port=5000, debug=False, threaded=True)
