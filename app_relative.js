/**
 * 房屋落图工具 - 主应用
 * 基于 OpenLayers 8.2.0 + 天地图
 */

// ============================================
// 全局状态
// ============================================
const AppState = {
    // 地图实例
    map: null,
    
    // 底图图层
    baseLayers: {},
    
    // 当前显示的底图类型
    currentMapType: 'vec',
    
    // 矢量数据源
    vectorSource: null,
    
    // 矢量图层
    vectorLayer: null,
    
    // 绘制交互
    drawInteraction: null,
    
    // 修改交互
    modifyInteraction: null,
    
    // 选中要素
    selectedFeature: null,
    
    // 台账数据
    ledgers: [],
    
    // 当前选中的台账
    selectedLedger: null,
    
    // 当前标签页
    currentTab: 'all',
    
    // 是否正在绘制
    isDrawing: false,
    
    // 搜索关键词
    searchKeyword: '',
    
    // ArcGIS 楼栋图层
    arcgisLayer: null,
    
    // 搜索高亮源
    highlightSource: null,
    
    // 搜索高亮图层
    highlightLayer: null,
    
    // 地下室备案标记图层
    basementHighlightLayer: null,
    
    // 地下室备案标记源
    basementHighlightSource: null
};

// ============================================
// 地下室备案状态
// ============================================
let isBasementPickMode = false;
let pendingBasementAttrs = null;
let pendingBasementCoord = null;
let basementRecords = [];
let selectedBasementId = null;
let basementPanelCollapsed = false;
// 正在编辑的记录 id（null 表示新增）
let editingBasementId = null;
// 保存请求进行中（防重复点击产生重复记录）
let savingBasement = false;

// 地下室备案记录本地暂存键（防止页面意外关闭导致数据丢失）
const BASEMENT_STORAGE_KEY = 'basement_records_local';

/**
 * 生成 32 位地下室编码（UUID，去掉连字符）
 */
function generateBasementUUID() {
    if (window.crypto && crypto.randomUUID) return crypto.randomUUID().replace(/-/g, '');
    return 'xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx'.replace(/x/g, () => (Math.random() * 16 | 0).toString(16));
}

/**
 * 将地下室备案记录暂存到 localStorage（作为服务器不可用时的兜底缓存）
 */
function saveBasementRecordsToLocal() {
    try {
        localStorage.setItem(BASEMENT_STORAGE_KEY, JSON.stringify(basementRecords));
    } catch (e) {
        console.warn('[地下室备案] 本地暂存失败:', e);
    }
}

/**
 * 在地图上添加地下室标记
 */
function addBasementMarker(record) {
    const point = new ol.Feature({
        geometry: new ol.geom.Point(ol.proj.fromLonLat([record.lon, record.lat])),
        basementId: record.id,
        selected: false
    });
    AppState.basementHighlightSource.addFeature(point);
}

/**
 * 移除地图上的地下室标记
 */
function removeBasementMarker(id) {
    if (!AppState.basementHighlightSource) return;
    const target = AppState.basementHighlightSource.getFeatures()
        .find(f => f.get('basementId') === id);
    if (target) AppState.basementHighlightSource.removeFeature(target);
}

// ============================================
// 地下室备案记录服务端接口（增删改查）
// 对接 FwaqPtdxsLsbaLdltController；归属标识 reporter = 登录用户名
// ============================================

/**
 * 当前用户的记录归属标识：登录用户名
 */
function getCurrentReporter() {
    return sessionStorage.getItem('loginUsername') || 'guest';
}

/**
 * 解析后端 HttpResponse 包装 { code, message, data }，非 200 抛错
 */
function parseBasementApiResponse(json, httpStatus) {
    if (!json || (json.code !== 200 && json.code !== '200')) {
        throw new Error((json && json.message) || `接口返回异常（HTTP ${httpStatus}）`);
    }
    return json.data;
}

/**
 * 新增备案记录 → 服务端，返回落库后的记录
 */
async function basementApiSave(record) {
    const resp = await fetch(CONFIG.basementApi.save, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(record)
    });
    const json = await resp.json().catch(() => null);
    return parseBasementApiResponse(json, resp.status);
}

/**
 * 按 reporter 查询本人全部备案记录
 */
async function basementApiQuery(reporter) {
    const url = `${CONFIG.basementApi.query}?reporter=${encodeURIComponent(reporter)}`;
    const resp = await fetch(url);
    const json = await resp.json().catch(() => null);
    const data = parseBasementApiResponse(json, resp.status);
    return Array.isArray(data) ? data : [];
}

/**
 * 修改备案记录（id 从请求体读取）→ 服务端，返回更新后的记录
 */
async function basementApiUpdate(record) {
    const resp = await fetch(CONFIG.basementApi.edit, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(record)
    });
    const json = await resp.json().catch(() => null);
    return parseBasementApiResponse(json, resp.status);
}

/**
 * 按 id + reporter 删除备案记录
 */
async function basementApiDelete(id, reporter) {
    const url = `${CONFIG.basementApi.remove}?id=${encodeURIComponent(id)}&reporter=${encodeURIComponent(reporter)}`;
    const resp = await fetch(url, { method: 'POST' });
    const json = await resp.json().catch(() => null);
    return parseBasementApiResponse(json, resp.status);
}

// 是否已加载过备案记录（进入备案落图/导入流程时才加载一次）
let basementRestored = false;

/**
 * 首次进入地下室备案落图/导入流程时，从服务器加载本人记录
 */
function ensureBasementRecordsRestored() {
    if (basementRestored) return;
    basementRestored = true;
    loadBasementRecordsFromServer();
}

/**
 * 规范化服务端/本地记录：经纬度转数值，补齐缺失字段
 */
function normalizeBasementRecord(r) {
    const lon = parseFloat(r.lon);
    const lat = parseFloat(r.lat);
    if (isNaN(lon) || isNaN(lat)) return null;
    const record = Object.assign({}, r, { lon, lat });
    if (!record.id) record.id = 'BSM' + Date.now().toString(36).toUpperCase() + Math.random().toString(36).slice(2, 6).toUpperCase();
    if (!record.dxsbm) record.dxsbm = generateBasementUUID();
    if (!record.reporter) record.reporter = getCurrentReporter();
    record.syncOp = record.syncOp || null;
    return record;
}

/**
 * 从服务器加载本人备案记录；
 * 本地暂存中标记为未同步（syncOp）的记录重新尝试上报
 */
async function loadBasementRecordsFromServer() {
    const reporter = getCurrentReporter();
    let serverRecords = null;
    try {
        serverRecords = await basementApiQuery(reporter);
    } catch (e) {
        console.warn('[地下室备案] 服务器记录加载失败:', e);
        showToast(`服务器记录加载失败（${e.message}），已恢复本地暂存记录`);
        restoreBasementRecordsFromLocal();
        return;
    }

    // 本地暂存中尚未同步到服务器的记录（上次保存/编辑时接口失败），重新尝试上报
    let localPending = [];
    try {
        const saved = JSON.parse(localStorage.getItem(BASEMENT_STORAGE_KEY) || '[]');
        if (Array.isArray(saved)) localPending = saved.filter(r => r && r.syncOp);
    } catch (e) { /* 忽略本地解析失败 */ }

    basementRecords = [];
    (serverRecords || []).forEach(r => {
        const record = normalizeBasementRecord(r);
        if (!record) return;
        basementRecords.push(record);
        addBasementMarker(record);
    });

    let retryFailed = 0;
    for (const r of localPending) {
        if (basementRecords.some(x => x.id === r.id)) continue;  // 已在服务器，跳过
        try {
            const saved = r.syncOp === 'update' ? await basementApiUpdate(r) : await basementApiSave(r);
            const record = normalizeBasementRecord(saved || r);
            if (!record) continue;
            record.syncOp = null;
            basementRecords.push(record);
            addBasementMarker(record);
        } catch (e) {
            console.warn('[地下室备案] 未同步记录重试失败:', e);
            retryFailed++;
            const record = normalizeBasementRecord(r);
            if (!record) continue;
            basementRecords.push(record);
            addBasementMarker(record);
        }
    }
    saveBasementRecordsToLocal();

    if (basementRecords.length > 0) {
        showBasementPanel();
        renderBasementList();
        showToast(`已从服务器加载 ${basementRecords.length} 条备案记录`
            + (retryFailed > 0 ? `，${retryFailed} 条本地未同步记录重试失败` : ''));
    }
}

/**
 * 服务器不可用时的兜底：从 localStorage 恢复暂存记录
 */
function restoreBasementRecordsFromLocal() {
    let saved = null;
    try {
        saved = JSON.parse(localStorage.getItem(BASEMENT_STORAGE_KEY) || 'null');
    } catch (e) {
        console.warn('[地下室备案] 本地暂存记录解析失败:', e);
    }
    if (!Array.isArray(saved) || saved.length === 0) return;

    saved.forEach(r => {
        const record = normalizeBasementRecord(r);
        if (!record) return;
        basementRecords.push(record);
        addBasementMarker(record);
    });

    if (basementRecords.length > 0) {
        showBasementPanel();
        renderBasementList();
        showToast(`已恢复 ${basementRecords.length} 条本地暂存的地下室备案记录`);
    }
}

// 页面关闭/刷新前提示保存，防止数据意外丢失（由 CONFIG.warnOnPageClose 控制，默认关闭）
window.addEventListener('beforeunload', function(e) {
    if (typeof CONFIG !== 'undefined' && !CONFIG.warnOnPageClose) return;
    if (basementRecords.length > 0) {
        e.preventDefault();
        e.returnValue = '';
    }
});

// 北京范围（经纬度）：严格限制天地图搜索结果
const BEIJING_BOUNDS = {
    minLon: 115.7,
    minLat: 39.4,
    maxLon: 117.4,
    maxLat: 41.6,
    toMapBound: function() {
        return `${this.minLon},${this.minLat},${this.maxLon},${this.maxLat}`;
    }
};

/**
 * 判断坐标是否在北京范围内
 */
function isInBeijing(lon, lat) {
    return lon >= BEIJING_BOUNDS.minLon && lon <= BEIJING_BOUNDS.maxLon &&
           lat >= BEIJING_BOUNDS.minLat && lat <= BEIJING_BOUNDS.maxLat;
}

// ============================================
// 初始化
// ============================================

document.addEventListener('DOMContentLoaded', function() {
    initLogin();
});

// ============================================
// 天地图源创建（参考 app.js）
// ============================================

/**
 * 创建天地图瓦片源（支持KEY轮询）
 */
function createTiandituSource(layerType) {
    const layerMap = {
        'vec': 'vec_w',
        'cva': 'cva_w',
        'img': 'img_w',
        'cia': 'cia_w'
    };
    
    const layerName = layerMap[layerType] || layerType;
    let key = TiandituKeyManager.getCurrentKey();
    key = TiandituKeyManager.recordUsage(key);
    
    const urls = [];
    for (let i = 0; i <= 7; i++) {
        urls.push(`https://t${i}.tianditu.gov.cn/${layerName}/wmts?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0&LAYER=${layerType}&STYLE=default&TILEMATRIXSET=w&FORMAT=tiles&TILEMATRIX={z}&TILEROW={y}&TILECOL={x}&tk=${key}`);
    }
    
    const source = new ol.source.XYZ({
        urls: urls,
        maxZoom: CONFIG.maxZoom,
        attributions: '\u00a9 \u5929\u5730\u56fe'
    });
    
    let errorCount = 0;
    const MAX_ERRORS = 5;
    
    source.on('tileloaderror', function(event) {
        errorCount++;
        console.warn(`[\u5929\u5730\u56fe] \u74e6\u7247\u52a0\u8f7d\u9519\u8bef (${errorCount}/${MAX_ERRORS}):`, event.tile.getKey());
        
        if (errorCount >= MAX_ERRORS) {
            console.warn('[\u5929\u5730\u56fe] \u8fde\u7eed\u591a\u6b21\u52a0\u8f7d\u5931\u8d25\uff0c\u89e6\u53d1Key\u8f6e\u6362');
            errorCount = 0;
            const newKey = TiandituKeyManager.getNextKey();
            if (newKey) {
                showToast('\u5929\u5730\u56feKey\u5df2\u81ea\u52a8\u8f6e\u6362\uff0c\u7ee7\u7eed\u52a0\u8f7d...');
                setTimeout(() => {
                    refreshTiandituSources();
                }, 1000);
            }
        }
    });
    
    source.on('tileloadend', function() {
        if (errorCount > 0) {
            errorCount = 0;
        }
    });
    
    return source;
}

/**
 * 初始化地图
 */
function initMap() {
    // 矢量底图
    AppState.baseLayers.vec = new ol.layer.Tile({
        source: createTiandituSource('vec'),
        visible: true
    });
    
    // 矢量注记
    AppState.baseLayers.vecLabel = new ol.layer.Tile({
        source: createTiandituSource('cva'),
        visible: true
    });
    
    // 影像底图
    AppState.baseLayers.img = new ol.layer.Tile({
        source: createTiandituSource('img'),
        visible: false
    });
    
    // 影像注记
    AppState.baseLayers.imgLabel = new ol.layer.Tile({
        source: createTiandituSource('cia'),
        visible: false
    });
    
    // 矢量数据源
    AppState.vectorSource = new ol.source.Vector();
    
    // 矢量图层
    AppState.vectorLayer = new ol.layer.Vector({
        source: AppState.vectorSource,
        style: function(feature) {
            const isLinked = feature.get('linked');
            const isSelected = feature.get('selected');
            
            let fillColor = isLinked ? 'rgba(102, 126, 234, 0.3)' : 'rgba(255, 107, 107, 0.2)';
            let strokeColor = isLinked ? '#667eea' : '#ff6b6b';
            let strokeWidth = isSelected ? 4 : 2;
            
            if (isSelected) {
                fillColor = 'rgba(102, 126, 234, 0.5)';
            }
            
            return new ol.style.Style({
                fill: new ol.style.Fill({
                    color: fillColor
                }),
                stroke: new ol.style.Stroke({
                    color: strokeColor,
                    width: strokeWidth
                })
            });
        },
        zIndex: 10
    });
    
    // ============================================
    // ArcGIS 楼栋图层（北京市）
    // ============================================
    AppState.arcgisLayer = new ol.layer.Tile({
        source: new ol.source.TileArcGISRest({
            url: 'https://fwaq.zjw.beijing.gov.cn/feature/arcgis/rest/services/sde_ywzt_build_2000/MapServer',
            params: {
                TRANSPARENT: true,
                FORMAT: 'PNG32'
            }
        }),
        opacity: 1,
        visible: true,
        zIndex: 6
    });
    
    // ============================================
    // 搜索高亮标记图层
    // ============================================
    AppState.highlightSource = new ol.source.Vector();
    
    AppState.highlightLayer = new ol.layer.Vector({
        source: AppState.highlightSource,
        style: new ol.style.Style({
            image: new ol.style.Circle({
                radius: 14,
                fill: new ol.style.Fill({ color: 'rgba(255, 59, 48, 0.35)' }),
                stroke: new ol.style.Stroke({ color: '#ff3b30', width: 3 })
            })
        }),
        zIndex: 50
    });
    
    // ============================================
    // 房屋详情查询高亮图层
    // ============================================
    AppState.buildingHighlightSource = new ol.source.Vector();
    
    AppState.buildingHighlightLayer = new ol.layer.Vector({
        source: AppState.buildingHighlightSource,
        style: new ol.style.Style({
            fill: new ol.style.Fill({ color: 'rgba(255, 59, 48, 0.35)' }),
            stroke: new ol.style.Stroke({ color: '#ff3b30', width: 3 })
        }),
        zIndex: 55
    });
    
    // ============================================
    // 地下室备案标记图层
    // ============================================
    AppState.basementHighlightSource = new ol.source.Vector();
    
    AppState.basementHighlightLayer = new ol.layer.Vector({
        source: AppState.basementHighlightSource,
        style: function(feature) {
            const isSelected = feature.get('selected');
            return new ol.style.Style({
                image: new ol.style.Circle({
                    radius: isSelected ? 16 : 12,
                    fill: new ol.style.Fill({ color: isSelected ? 'rgba(102, 126, 234, 0.6)' : 'rgba(102, 126, 234, 0.45)' }),
                    stroke: new ol.style.Stroke({ color: isSelected ? '#667eea' : '#764ba2', width: isSelected ? 4 : 2 })
                })
            });
        },
        zIndex: 60
    });
    
    // 创建视图（默认北京）
    const view = new ol.View({
        center: ol.proj.fromLonLat([116.4074, 39.9042]),
        zoom: 12,
        minZoom: CONFIG.minZoom,
        maxZoom: CONFIG.maxZoom
    });
    
    // 创建地图
    AppState.map = new ol.Map({
        target: 'map-container',
        layers: [
            AppState.baseLayers.vec,
            AppState.baseLayers.img,
            AppState.baseLayers.vecLabel,
            AppState.baseLayers.imgLabel,
            AppState.arcgisLayer,
            AppState.vectorLayer,
            AppState.highlightLayer,
            AppState.buildingHighlightLayer,
            AppState.basementHighlightLayer
        ],
        view: view,
        controls: ol.control.defaults.defaults({
            zoom: false,
            attribution: false,
            rotate: false
        }).extend([
            new ol.control.Zoom({
                className: 'ol-zoom'
            })
        ])
    });
    
    // 同步楼栋图层按钮状态（默认开启）
    syncBuildingLayerButton();
    
    console.log('[\u5730\u56fe] \u521d\u59cb\u5316\u5b8c\u6210');
}

/**
 * 刷新天地图源
 */
function refreshTiandituSources() {
    AppState.baseLayers.vec.setSource(createTiandituSource('vec'));
    AppState.baseLayers.vecLabel.setSource(createTiandituSource('cva'));
    AppState.baseLayers.img.setSource(createTiandituSource('img'));
    AppState.baseLayers.imgLabel.setSource(createTiandituSource('cia'));
    console.log('[\u5730\u56fe\u6e90] \u5df2\u5237\u65b0\u5929\u5730\u56fe\u74e6\u7247\u6e90');
}

/**
 * 切换地图类型
 */
function switchMapType(type) {
    AppState.currentMapType = type;
    
    document.getElementById('btn-vec').classList.toggle('active', type === 'vec');
    document.getElementById('btn-img').classList.toggle('active', type === 'img');
    
    if (type === 'vec') {
        AppState.baseLayers.vec.setVisible(true);
        AppState.baseLayers.vecLabel.setVisible(true);
        AppState.baseLayers.img.setVisible(false);
        AppState.baseLayers.imgLabel.setVisible(false);
    } else {
        AppState.baseLayers.vec.setVisible(false);
        AppState.baseLayers.vecLabel.setVisible(false);
        AppState.baseLayers.img.setVisible(true);
        AppState.baseLayers.imgLabel.setVisible(true);
    }
}

// ============================================
// 地图事件
// ============================================

function setupMapEvents() {
    // 点击事件
    AppState.map.on('click', function(event) {
        if (linkLedgerId) {
            if (!pendingHouseLink) pickLedgerBuilding(event.pixel);
            return;
        }
        // 地下室备案拾取模式优先
        if (isBasementPickMode) {
            finishBasementPick(event.pixel);
            return;
        }
        
        // 房屋编码拾取模式优先
        if (isHouseCodePickMode) {
            finishHouseCodePickMode(event.pixel);
            return;
        }
        
        // 坐标复制到剪贴板模式
        if (isCopyPickMode) {
            const coord = ol.proj.toLonLat(event.coordinate);
            finishCopyPickMode(coord[0], coord[1]);
            return;
        }
        
        // 地图拾取模式优先
        if (currentPickLedgerId) {
            const coord = ol.proj.toLonLat(event.coordinate);
            finishMapPick(coord[0], coord[1]);
            return;
        }
        
        const feature = AppState.map.forEachFeatureAtPixel(event.pixel, function(f) {
            return f;
        }, {
            layerFilter: function(layer) {
                return layer === AppState.vectorLayer;
            }
        });
        
        if (feature) {
            selectFeature(feature);
            return;
        }
        
        // 如果楼栋图层开启且未点击到矢量要素，尝试 Identify 查询楼栋
        if (AppState.arcgisLayer && AppState.arcgisLayer.getVisible()) {
            identifyBuilding(event.pixel);
        } else {
            clearSelection();
            hideBuildingPanel();
            AppState.highlightSource.clear();
            AppState.buildingHighlightSource.clear();
        }
    });
    
    // 鼠标移动事件
    AppState.map.on('pointermove', function(event) {
        if (linkLedgerId || isBasementPickMode || isHouseCodePickMode || isCopyPickMode || currentPickLedgerId) {
            AppState.map.getTargetElement().style.cursor = 'crosshair';
            return;
        }
        
        const feature = AppState.map.forEachFeatureAtPixel(event.pixel, function(f) {
            return f;
        }, {
            layerFilter: function(layer) {
                return layer === AppState.vectorLayer;
            }
        });
        
        AppState.map.getTargetElement().style.cursor = feature ? 'pointer' : '';
        
        // 更新坐标显示
        const coord = ol.proj.toLonLat(event.coordinate);
        document.getElementById('mouse-coords').textContent = 
            `\u7ecf\u5ea6: ${coord[0].toFixed(5)}  \u7eac\u5ea6: ${coord[1].toFixed(5)}`;
    });
    
    // 比例尺更新
    AppState.map.on('moveend', function() {
        const view = AppState.map.getView();
        const resolution = view.getResolution();
        const units = view.getProjection().getUnits();
        let scale = Math.round(resolution * 1000);
        document.getElementById('map-scale').textContent = `\u6bd4\u4f8b\u5c3a: 1:${scale.toLocaleString()}`;
    });
}

// ============================================
// 台账数据管理
// ============================================

/**
 * 初始化台账数据（默认空，需用户导入）
 */
function loadDemoData() {
    AppState.ledgers = [];
    renderLedgerList();
}

/**
 * 添加演示要素到地图（北京坐标）
 */
function addDemoFeatures() {
    const center = [116.4074, 39.9042];
    
    // 创建一些演示多边形
    const demoGeometries = [
        [[center[0]-0.03, center[1]-0.02], [center[0]-0.01, center[1]-0.02], [center[0]-0.01, center[1]], [center[0]-0.03, center[1]], [center[0]-0.03, center[1]-0.02]],
        [[center[0]+0.01, center[1]-0.01], [center[0]+0.03, center[1]-0.01], [center[0]+0.03, center[1]+0.01], [center[0]+0.01, center[1]+0.01], [center[0]+0.01, center[1]-0.01]],
        [[center[0]-0.02, center[1]+0.01], [center[0], center[1]+0.01], [center[0], center[1]+0.03], [center[0]-0.02, center[1]+0.03], [center[0]-0.02, center[1]+0.01]],
        [[center[0]+0.02, center[1]+0.02], [center[0]+0.04, center[1]+0.02], [center[0]+0.04, center[1]+0.04], [center[0]+0.02, center[1]+0.04], [center[0]+0.02, center[1]+0.02]],
    ];
    
    const linkedLedgers = AppState.ledgers.filter(l => l.linked);
    
    demoGeometries.forEach((coords, index) => {
        if (linkedLedgers[index]) {
            const polygon = new ol.geom.Polygon([coords.map(c => ol.proj.fromLonLat(c))]);
            const feature = new ol.Feature({
                geometry: polygon,
                linked: true,
                selected: false,
                ledgerId: linkedLedgers[index].id
            });
            AppState.vectorSource.addFeature(feature);
        }
    });
}

// ============================================
// 台账列表渲染
// ============================================

function renderLedgerList() {
    const listEl = document.getElementById('ledger-list');
    const countEl = document.getElementById('ledger-count');
    
    let filtered = AppState.ledgers;
    
    // 标签过滤
    if (AppState.currentTab === 'mapped') {
        filtered = filtered.filter(l => !!l.fwbm);
    } else if (AppState.currentTab === 'located') {
        filtered = filtered.filter(l => !l.fwbm && !!l.kjwz && l.lon !== null && l.lat !== null);
    } else if (AppState.currentTab === 'unmapped') {
        filtered = filtered.filter(l => !l.fwbm && (!l.kjwz || l.lon === null || l.lat === null));
    }
    
    // 搜索过滤
    if (AppState.searchKeyword) {
        const kw = AppState.searchKeyword.toLowerCase();
        filtered = filtered.filter(l => 
            (l.name || '').toLowerCase().includes(kw) || 
            (l.id || '').toLowerCase().includes(kw) ||
            (l.address || '').toLowerCase().includes(kw) ||
            (l.fwbm || '').toLowerCase().includes(kw)
        );
    }
    
    countEl.textContent = `共 ${filtered.length} 条`;
    
    if (filtered.length === 0) {
        listEl.innerHTML = '<div style="text-align:center;padding:40px 20px;color:#999;font-size:13px;">暂无台账数据</div>';
        return;
    }
    
    listEl.innerHTML = filtered.map(ledger => {
        const hasFwbm = !!ledger.fwbm;
        const hasKjwz = !!ledger.kjwz && ledger.lon !== null && ledger.lat !== null;
        
        let tagClass = 'unlinked';
        let tagText = '未上图';
        let subInfo = '';
        
        if (hasFwbm) {
            tagClass = '';
            tagText = '已上图';
            subInfo = `<span>房屋编码: ${ledger.fwbm}</span>`;
        } else if (hasKjwz) {
            tagClass = 'location-linked';
            tagText = '有位置';
            subInfo = `<span>坐标: ${ledger.lon.toFixed(5)}, ${ledger.lat.toFixed(5)}</span>`;
        } else {
            tagClass = 'unlinked';
            tagText = '未上图';
            subInfo = `<button class="ledger-link-btn" onclick="event.stopPropagation(); startLinkLedger('${ledger.id}')">关联</button>`;
        }
        
        return `
            <div class="ledger-item ${AppState.selectedLedger?.id === ledger.id ? 'active' : ''}" 
                 data-id="${ledger.id}" 
                 onclick="selectLedger('${ledger.id}')">
                <div class="ledger-item-header">
                    <div class="ledger-item-name">${ledger.name || '未命名台账'}</div>
                    <div class="ledger-item-tag ${tagClass}">${tagText}</div>
                </div>
                <div class="ledger-item-info">
                    <span>&#128205; ${ledger.address || '-'}</span>
                    ${subInfo}
                </div>
            </div>
        `;
    }).join('');
}

function switchTab(tab) {
    AppState.currentTab = tab;
    document.querySelectorAll('.panel-tab').forEach(t => {
        t.classList.toggle('active', t.dataset.tab === tab);
    });
    renderLedgerList();
}

function handleSearch(keyword) {
    AppState.searchKeyword = keyword;
    renderLedgerList();
}

function selectLedger(id) {
    const ledger = AppState.ledgers.find(l => l.id === id);
    if (!ledger) return;
    
    AppState.selectedLedger = ledger;
    renderLedgerList();
    
    // 查找并选中对应的地图要素
    const features = AppState.vectorSource.getFeatures();
    const targetFeature = features.find(f => f.get('ledgerId') === id);
    
    if (targetFeature) {
        selectFeature(targetFeature);
    } else {
        clearSelection();
    }
    
    showToast(`\u5df2\u9009\u4e2d: ${ledger.name}`);
}

// ============================================
// 要素选择
// ============================================

function selectFeature(feature) {
    // 清除之前的选中状态
    clearSelection(false);
    
    // 清除房屋详情查询高亮
    AppState.buildingHighlightSource.clear();
    
    feature.set('selected', true);
    AppState.selectedFeature = feature;
    
    // 更新台账选中状态
    const ledgerId = feature.get('ledgerId');
    if (ledgerId) {
        AppState.selectedLedger = AppState.ledgers.find(l => l.id === ledgerId);
        renderLedgerList();
    }
    
    // 高亮样式更新
    feature.changed();
}

function clearSelection(updateUI = true) {
    if (AppState.selectedFeature) {
        AppState.selectedFeature.set('selected', false);
        AppState.selectedFeature.changed();
        AppState.selectedFeature = null;
    }
    
    if (updateUI) {
        AppState.selectedLedger = null;
        renderLedgerList();
    }
}

// ============================================
// 绘制与关联
// ============================================

function startDraw() {
    if (!AppState.selectedLedger) {
        showToast('\u8bf7\u5148\u9009\u62e9\u4e00\u4e2a\u9700\u8981\u5173\u8054\u7684\u53f0\u8d26');
        return;
    }
    
    if (AppState.isDrawing) {
        stopDraw();
        return;
    }
    
    AppState.isDrawing = true;
    
    AppState.drawInteraction = new ol.interaction.Draw({
        source: AppState.vectorSource,
        type: 'Polygon'
    });
    
    AppState.drawInteraction.on('drawend', function(event) {
        const feature = event.feature;
        feature.set('linked', false);
        feature.set('selected', false);
        feature.set('ledgerId', null);
        
        stopDraw();
        
        // 显示关联确认弹窗
        showLinkModal(feature);
    });
    
    AppState.map.addInteraction(AppState.drawInteraction);
    showToast('\u8bf7\u5728\u5730\u56fe\u4e0a\u7ed8\u5236\u5173\u8054\u533a\u57df\uff0c\u53cc\u51fb\u7ed3\u675f\u7ed8\u5236');
}

function stopDraw() {
    AppState.isDrawing = false;
    if (AppState.drawInteraction) {
        AppState.map.removeInteraction(AppState.drawInteraction);
        AppState.drawInteraction = null;
    }
}

let pendingFeature = null;

function showLinkModal(feature) {
    pendingFeature = feature;
    document.getElementById('link-modal-body').innerHTML = `
        \u5c06\u533a\u57df\u4e0e\u53f0\u8d26 <strong>${AppState.selectedLedger.name}</strong> (\u7f16\u53f7: ${AppState.selectedLedger.id}) \u8fdb\u884c\u5173\u8054\uff1f
        <br><br>
        <span style="color:#999;font-size:12px;">\u7ed8\u5236\u5b8c\u6210\u540e\uff0c\u60a8\u4ecd\u53ef\u4ee5\u7ee7\u7eed\u8c03\u6574\u8fb9\u754c\u3002</span>
    `;
    document.getElementById('link-modal').classList.add('visible');
}

function closeLinkModal() {
    document.getElementById('link-modal').classList.remove('visible');
    if (pendingFeature) {
        AppState.vectorSource.removeFeature(pendingFeature);
        pendingFeature = null;
    }
}

function confirmLink() {
    if (pendingFeature && AppState.selectedLedger) {
        pendingFeature.set('linked', true);
        pendingFeature.set('ledgerId', AppState.selectedLedger.id);
        pendingFeature.changed();
        
        // 更新台账关联状态
        const ledger = AppState.ledgers.find(l => l.id === AppState.selectedLedger.id);
        if (ledger) {
            ledger.linked = true;
        }
        
        renderLedgerList();
        showToast(`\u5df2\u5c06\u533a\u57df\u4e0e ${AppState.selectedLedger.name} \u5173\u8054`);
    }
    
    document.getElementById('link-modal').classList.remove('visible');
    pendingFeature = null;
}

// ============================================
// 工具函数
// ============================================

function togglePanel() {
    const panel = document.getElementById('ledger-panel');
    const toggle = document.getElementById('panel-toggle');
    panel.classList.toggle('collapsed');
    toggle.innerHTML = panel.classList.contains('collapsed') ? '&#9654;' : '&#9664;';
}

/**
 * 显示左侧台账面板（成功导入台账后调用）
 */
function showLedgerPanel() {
    const panel = document.getElementById('ledger-panel');
    const toggle = document.getElementById('panel-toggle');
    // 与片区落点面板互斥
    const pianPanel = document.getElementById('pian-panel');
    if (pianPanel) pianPanel.classList.add('hidden-panel');
    if (panel) {
        panel.classList.remove('hidden-panel');
        panel.classList.remove('collapsed');
    }
    if (toggle) {
        toggle.innerHTML = '&#9664;';
    }
}

/**
 * 切换主导航工具
 */
function switchMainTool(tool) {
    document.querySelectorAll('.header-menu-item').forEach(item => {
        item.classList.remove('active');
    });
    const target = document.querySelector('.header-menu-item');
    if (target) target.classList.add('active');
}

/**
 * 展开/收起顶部菜单的子菜单（房屋落图 / 片区落点）
 */
function toggleAdvancedMenu(event) {
    event.stopPropagation();
    const submenu = event.currentTarget.querySelector('.header-submenu');
    if (!submenu) return;
    const willOpen = !submenu.classList.contains('open');
    document.querySelectorAll('.header-submenu').forEach(s => s.classList.remove('open'));
    if (willOpen) submenu.classList.add('open');
}

// 点击页面其它位置关闭所有子菜单
document.addEventListener('click', function() {
    document.querySelectorAll('.header-submenu').forEach(s => s.classList.remove('open'));
});

function locatePosition() {
    const input = prompt('\u8bf7\u8f93\u5165\u7ecf\u7eac\u5ea6\u5750\u6807\uff08\u683c\u5f0f\uff1a113.1231,32.122 \u6216 113.1231 32.122\uff09\uff1a');
    if (!input || !input.trim()) return;

    const trimmed = input.trim();
    const parts = trimmed.split(/,|\s+/).filter(s => s.length > 0);

    let lon = NaN, lat = NaN;
    if (parts.length >= 2) {
        lon = parseFloat(parts[0]);
        lat = parseFloat(parts[1]);
    }

    if (isNaN(lon) || isNaN(lat)) {
        showToast('\u5750\u6807\u683c\u5f0f\u9519\u8bef\uff0c\u8bf7\u6309\u6b63\u786e\u683c\u5f0f\u8f93\u5165');
        return;
    }

    if (lon < -180 || lon > 180 || lat < -90 || lat > 90) {
        showToast('\u5750\u6807\u6570\u503c\u8d85\u51fa\u6709\u6548\u8303\u56f4');
        return;
    }

    // \u6e05\u9664\u65e7\u9ad8\u4eae\uff0c\u6dfb\u52a0\u65b0\u9ad8\u4eae
    AppState.highlightSource.clear();
    const highlightFeature = new ol.Feature({
        geometry: new ol.geom.Point(ol.proj.fromLonLat([lon, lat]))
    });
    AppState.highlightSource.addFeature(highlightFeature);

    AppState.map.getView().animate({
        center: ol.proj.fromLonLat([lon, lat]),
        zoom: 18,
        duration: 1000
    });

    showToast(`\u5df2\u5b9a\u4f4d\u5230\uff1a${lon.toFixed(5)}, ${lat.toFixed(5)}`);
}

function fitToExtent() {
    const extent = AppState.vectorSource.getExtent();
    if (extent && extent[0] !== Infinity) {
        AppState.map.getView().fit(extent, {
            padding: [50, 50, 50, 50],
            duration: 800
        });
    } else {
        AppState.map.getView().animate({
            center: ol.proj.fromLonLat([116.4074, 39.9042]),
            zoom: 12,
            duration: 800
        });
    }
}

// ============================================
// ArcGIS 楼栋图层控制
// ============================================

/**
 * 同步楼栋图层按钮样式
 */
function syncBuildingLayerButton() {
    if (!AppState.arcgisLayer) return;
    const visible = AppState.arcgisLayer.getVisible();
    const btn = document.getElementById('btn-buildings');
    if (btn) {
        btn.classList.toggle('active', visible);
    }
}

/**
 * 切换楼栋图层显示
 */
function toggleBuildingsLayer() {
    if (!AppState.arcgisLayer) return;
    
    const visible = !AppState.arcgisLayer.getVisible();
    AppState.arcgisLayer.setVisible(visible);
    
    // 更新按钮样式
    syncBuildingLayerButton();
    
    showToast(visible ? '\u5df2\u663e\u793a\u5317\u4eac\u5e02\u697c\u680b\u56fe\u5c42' : '\u5df2\u9690\u85cf\u5317\u4eac\u5e02\u697c\u680b\u56fe\u5c42');
    
    // 如果开启且当前不在北京附近，提示用户跳转
    if (visible) {
        const center = ol.proj.toLonLat(AppState.map.getView().getCenter());
        const beijing = [116.4074, 39.9042];
        const distance = Math.sqrt(
            Math.pow(center[0] - beijing[0], 2) + 
            Math.pow(center[1] - beijing[1], 2)
        );
        if (distance > 2) {
            showToast('\u6b63\u5728\u8df3\u8f6c\u5230\u5317\u4eac\u5e02...');
            goToBeijing();
        }
    }
}

// ============================================
// ArcGIS 楼栋地址搜索（Query）
// ============================================

let buildingSearchTimer = null;
let buildingSearchAbort = null;
// 搜索模式：poi=天地图兴趣点（模糊），fwbm=楼栋图层房屋编码（精确）
let buildingSearchMode = 'poi';

/**
 * 切换搜索模式（兴趣点 / 房屋编码）
 */
function setSearchMode(mode) {
    if (mode !== 'poi' && mode !== 'fwbm') return;
    buildingSearchMode = mode;
    document.getElementById('search-mode-poi').classList.toggle('active', mode === 'poi');
    document.getElementById('search-mode-fwbm').classList.toggle('active', mode === 'fwbm');
    const input = document.getElementById('building-search-input');
    input.placeholder = mode === 'fwbm'
        ? '输入完整房屋编码，精确查询楼栋...'
        : '搜索兴趣点名称、地址...';
    // 切换模式时清空当前输入与结果
    input.value = '';
    document.getElementById('building-search-dropdown').classList.remove('active');
    document.getElementById('building-search-clear').classList.remove('visible');
    if (buildingSearchAbort) buildingSearchAbort.abort();
    input.focus();
}

/**
 * 处理楼栋地址搜索输入（防抖）
 */
function handleBuildingSearch(keyword) {
    const clearBtn = document.getElementById('building-search-clear');
    clearBtn.classList.toggle('visible', !!keyword);

    if (buildingSearchTimer) clearTimeout(buildingSearchTimer);

    if (!keyword.trim()) {
        document.getElementById('building-search-dropdown').classList.remove('active');
        return;
    }

    buildingSearchTimer = setTimeout(() => {
        if (buildingSearchMode === 'fwbm') {
            searchByHouseCode(keyword.trim());
        } else {
            doBuildingSearch(keyword.trim());
        }
    }, 400);
}

/**
 * 按房屋编码（PFHOUSEID）精确查询楼栋图层并列出候选
 */
async function searchByHouseCode(code) {
    const dropdown = document.getElementById('building-search-dropdown');
    dropdown.innerHTML = '<div class="building-search-loading">正在按房屋编码查询...</div>';
    dropdown.classList.add('active');

    if (buildingSearchAbort) buildingSearchAbort.abort();
    buildingSearchAbort = new AbortController();

    try {
        // 精确匹配 PFHOUSEID（防注入：转义单引号）
        const safeCode = code.replace(/'/g, "''");
        const params = new URLSearchParams({
            f: 'json',
            where: `PFHOUSEID='${safeCode}'`,
            outFields: 'PFHOUSEID,ADRESS,QXNAME,JDNAME,LDNAME',
            returnGeometry: 'true',
            outSR: '4326'
        });
        const url = `https://fwaq.zjw.beijing.gov.cn/feature/arcgis/rest/services/sde_ywzt_build_2000/MapServer/0/query?${params.toString()}`;

        const response = await fetch(url, { mode: 'cors', signal: buildingSearchAbort.signal });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const data = await response.json();
        if (data.error) throw new Error(data.error.message || '图层服务查询失败');

        const features = data.features || [];
        if (features.length === 0) {
            dropdown.innerHTML = '<div class="building-search-empty">未找到该房屋编码对应的楼栋，请核对编码是否完整准确</div>';
            return;
        }
        renderFwbmSearchResults(features);
    } catch (error) {
        if (error.name === 'AbortError') return;
        console.warn('[搜索] 房屋编码查询失败:', error);
        dropdown.innerHTML = '<div class="building-search-empty">查询失败，请检查网络或服务访问</div>';
    }
}

/**
 * 渲染房屋编码查询结果（多条时供用户选择）
 */
function renderFwbmSearchResults(features) {
    const dropdown = document.getElementById('building-search-dropdown');
    AppState._fwbmSearchResults = features;

    dropdown.innerHTML = features.map((f, idx) => {
        const attrs = f.attributes || {};
        const addr = attrs.ADRESS || '（无地址）';
        const hasGeom = !!(f.geometry && (f.geometry.rings || f.geometry.x !== undefined));
        return `
            <div class="building-search-item" onclick="locateToFwbmResult(${idx})">
                <span class="building-search-item-icon">&#127968;</span>
                <div style="flex:1;min-width:0;">
                    <div style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-weight:500;">${escapeHtml(addr)}</div>
                    <div style="font-size:11px;color:#999;">编码: ${escapeHtml(attrs.PFHOUSEID || '-')}${hasGeom ? '' : '（无空间图形，无法定位）'}</div>
                </div>
            </div>
        `;
    }).join('');
}

/**
 * 定位到房屋编码查询结果（缩放到楼栋面并高亮）
 */
function locateToFwbmResult(idx) {
    const features = AppState._fwbmSearchResults;
    if (!features || !features[idx]) return;
    const f = features[idx];
    const attrs = f.attributes || {};
    const geom = f.geometry || {};

    document.getElementById('building-search-dropdown').classList.remove('active');

    AppState.buildingHighlightSource.clear();

    if (geom.rings && geom.rings.length > 0) {
        // 面要素：转 4326 → 3857 后高亮并缩放到范围
        const rings3857 = geom.rings.map(ring => ring.map(pt => ol.proj.fromLonLat(pt)));
        const polygon = new ol.geom.Polygon(rings3857);
        AppState.buildingHighlightSource.addFeature(new ol.Feature({ geometry: polygon }));
        AppState.map.getView().fit(polygon, {
            padding: [80, 80, 80, 80],
            maxZoom: 19,
            duration: 800
        });
    } else if (geom.x !== undefined && geom.y !== undefined) {
        // 点要素兜底
        const center = ol.proj.fromLonLat([geom.x, geom.y]);
        AppState.buildingHighlightSource.addFeature(new ol.Feature({ geometry: new ol.geom.Point(center) }));
        AppState.map.getView().animate({ center, zoom: 18, duration: 800 });
    } else {
        showToast('该记录无空间图形，无法定位');
        return;
    }

    showToast(`已定位到：${attrs.ADRESS || attrs.PFHOUSEID || '目标楼栋'}`);
}

/**
 * 执行兴趣点搜索（天地图 POI 搜索）
 */
async function doBuildingSearch(keyword) {
    const dropdown = document.getElementById('building-search-dropdown');
    dropdown.innerHTML = '<div class="building-search-loading">搜索中...</div>';
    dropdown.classList.add('active');
    
    if (buildingSearchAbort) buildingSearchAbort.abort();
    buildingSearchAbort = new AbortController();
    
    try {
        // 限制在北京范围内搜索
        const mapBound = BEIJING_BOUNDS.toMapBound();
        
        // 使用 TiandituKeyManager 获取当前 KEY（参考 app.js）
        let key = TiandituKeyManager.getCurrentKey();
        key = TiandituKeyManager.recordUsage(key);
        
        const postStr = JSON.stringify({
            keyWord: keyword,
            level: 12,
            mapBound: mapBound,
            queryType: 1,
            start: 0,
            count: 20
        });
        
        const url = `https://api.tianditu.gov.cn/v2/search?postStr=${encodeURIComponent(postStr)}&type=query&tk=${key}`;
        
        const response = await fetch(url, { 
            mode: 'cors',
            signal: buildingSearchAbort.signal
        });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        
        const data = await response.json();
        
        // 严格过滤：只保留北京范围内的结果
        const filteredPois = (data.pois || []).filter(poi => {
            const center = parseTiandituPoint(poi.point || poi.lonlat);
            if (!center) return false;
            return isInBeijing(center[0], center[1]);
        });
        
        if (filteredPois.length > 0) {
            renderBuildingSearchResults(filteredPois);
        } else {
            dropdown.innerHTML = '<div class="building-search-empty">未在北京范围内找到匹配的兴趣点</div>';
        }
    } catch (error) {
        if (error.name === 'AbortError') return;
        console.warn('[搜索] 天地图 POI 查询失败:', error);
        dropdown.innerHTML = '<div class="building-search-empty">搜索失败，请检查网络或服务访问</div>';
    }
}

/**
 * 渲染搜索结果下拉列表
 */
function renderBuildingSearchResults(pois) {
    const dropdown = document.getElementById('building-search-dropdown');
    
    dropdown.innerHTML = pois.map((poi, idx) => {
        const name = poi.name || '未知兴趣点';
        const addr = poi.address || '';
        return `
            <div class="building-search-item" onclick="locateToBuilding(${idx})">
                <span class="building-search-item-icon">&#128205;</span>
                <div style="flex:1;min-width:0;">
                    <div style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-weight:500;">${name}</div>
                    ${addr ? `<div style="font-size:11px;color:#999;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${addr}</div>` : ''}
                </div>
            </div>
        `;
    }).join('');
    
    // 缓存结果供定位使用
    AppState._searchResults = pois;
}

/**
 * 定位到指定兴趣点
 */
function locateToBuilding(resultIndex) {
    const pois = AppState._searchResults;
    if (!pois || !pois[resultIndex]) return;
    
    const poi = pois[resultIndex];
    let center = parseTiandituPoint(poi.point || poi.lonlat);
    
    if (!center) {
        showToast('无法获取兴趣点位置');
        return;
    }
    
    // 关闭下拉
    document.getElementById('building-search-dropdown').classList.remove('active');
    
    // 清除旧高亮，添加新高亮
    AppState.highlightSource.clear();
    const highlightFeature = new ol.Feature({
        geometry: new ol.geom.Point(ol.proj.fromLonLat(center))
    });
    AppState.highlightSource.addFeature(highlightFeature);
    
    // 定位
    AppState.map.getView().animate({
        center: ol.proj.fromLonLat(center),
        zoom: 18,
        duration: 800
    });
    
    const name = poi.name || '选定位置';
    showToast(`已定位到：${name}`);
}

/**
 * 解析天地图返回的坐标字符串
 */
function parseTiandituPoint(pointValue) {
    if (!pointValue) return null;
    
    // 处理 "lon,lat" 字符串
    if (typeof pointValue === 'string') {
        const parts = pointValue.split(',').map(s => parseFloat(s.trim()));
        if (parts.length >= 2 && !isNaN(parts[0]) && !isNaN(parts[1])) {
            return [parts[0], parts[1]];
        }
    }
    
    // 处理 { lon: ..., lat: ... } 对象
    if (typeof pointValue === 'object') {
        const lon = parseFloat(pointValue.lon);
        const lat = parseFloat(pointValue.lat);
        if (!isNaN(lon) && !isNaN(lat)) {
            return [lon, lat];
        }
    }
    
    return null;
}

/**
 * 清空楼栋搜索
 */
function clearBuildingSearch() {
    const input = document.getElementById('building-search-input');
    input.value = '';
    document.getElementById('building-search-dropdown').classList.remove('active');
    document.getElementById('building-search-clear').classList.remove('visible');
    if (buildingSearchAbort) buildingSearchAbort.abort();
    AppState._searchResults = null;
    AppState._fwbmSearchResults = null;
    AppState.highlightSource.clear();
}

// ============================================
// ArcGIS Identify 楼栋属性查询
// ============================================

/**
 * 根据像素坐标查询楼栋属性
 */
async function identifyBuilding(pixel) {
    if (isIdentifyingBuilding) return;
    isIdentifyingBuilding = true;
    showMapLoading('正在查询房屋信息...');
    AppState.buildingHighlightSource.clear();
    
    try {
        const coordinate = AppState.map.getCoordinateFromPixel(pixel);
        const lonlat = ol.proj.toLonLat(coordinate);
        
        const view = AppState.map.getView();
        const extent = view.calculateExtent(AppState.map.getSize());
        const mapExtent = ol.proj.transformExtent(extent, 'EPSG:3857', 'EPSG:4326');
        const size = AppState.map.getSize();
        
        const params = new URLSearchParams({
            f: 'json',
            geometry: `${lonlat[0]},${lonlat[1]}`,
            geometryType: 'esriGeometryPoint',
            sr: '4326',
            layers: 'all',
            mapExtent: `${mapExtent[0]},${mapExtent[1]},${mapExtent[2]},${mapExtent[3]}`,
            tolerance: '5',
            imageDisplay: `${size[0]},${size[1]},96`,
            returnGeometry: 'true'
        });
        
        const url = `https://fwaq.zjw.beijing.gov.cn/feature/arcgis/rest/services/sde_ywzt_build_2000/MapServer/identify?${params.toString()}`;
        
        const response = await fetch(url, { mode: 'cors' });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        
        const data = await response.json();
        
        if (data.results && data.results.length > 0) {
            // 取第一个结果
            const result = data.results[0];
            showBuildingPanel(result.attributes || {});
            
            // 高亮查询到的房屋图斑
            if (result.geometry) {
                try {
                    const esriFormat = new ol.format.EsriJSON();
                    const geometry = esriFormat.readGeometry(result.geometry, {
                        dataProjection: 'EPSG:4326',
                        featureProjection: 'EPSG:3857'
                    });
                    const feature = new ol.Feature({ geometry: geometry });
                    AppState.buildingHighlightSource.clear();
                    AppState.buildingHighlightSource.addFeature(feature);
                } catch (geoErr) {
                    console.warn('[Identify] 几何解析失败:', geoErr);
                }
            }
        } else {
            hideBuildingPanel();
        }
    } catch (error) {
        console.warn('[Identify] 查询失败:', error);
        hideBuildingPanel();
    } finally {
        isIdentifyingBuilding = false;
        hideMapLoading();
    }
}

/**
 * 显示楼栋属性面板
 */
function showBuildingPanel(attributes) {
    const panel = document.getElementById('building-panel');
    const content = document.getElementById('building-panel-content');
    if (!panel || !content) return;
    
    // 仅显示指定字段，按固定顺序
    const fieldLabels = {
        'ADRESS': '地址',
        'JDNAME': '街道',
        'LDNAME': '楼栋',
        'PFHOUSEID': '房屋编码',
        'QXNAME': '区县'
    };
    
    const entries = Object.keys(fieldLabels)
        .filter(key => attributes[key] !== null && attributes[key] !== undefined && String(attributes[key]).trim() !== '')
        .map(key => [fieldLabels[key], attributes[key]]);
    
    if (entries.length === 0) {
        content.innerHTML = '<div style="color:#999;text-align:center;padding:20px;">\u6682\u65e0\u5c5e\u6027\u4fe1\u606f</div>';
    } else {
        content.innerHTML = entries.map(([label, value]) => `
            <div class="building-attr-row">
                <div class="building-attr-key">${label}</div>
                <div class="building-attr-value">${value}</div>
            </div>
        `).join('');
    }
    
    panel.classList.add('active');
}

/**
 * 隐藏楼栋属性面板
 */
function hideBuildingPanel() {
    const panel = document.getElementById('building-panel');
    if (panel) panel.classList.remove('active');
    if (AppState.buildingHighlightSource) AppState.buildingHighlightSource.clear();
}

/**
 * 跳转北京视图
 */
function goToBeijing() {
    AppState.map.getView().animate({
        center: ol.proj.fromLonLat([116.4074, 39.9042]),
        zoom: 14,
        duration: 1200
    });
}

// ============================================
// 地下室备案落图
// ============================================

/**
 * 开始地下室备案落图流程
 */
function startBasementRecord() {
    if (linkLedgerId) cancelLedgerLink();
    // 首次进入落图流程时，恢复本地暂存的备案记录
    ensureBasementRecordsRestored();
    
    // 如果已经在该模式，则取消
    if (isBasementPickMode) {
        cancelBasementPickMode();
        return;
    }
    
    // 取消其他可能冲突的地图拾取模式
    if (isHouseCodePickMode) cancelHouseCodePickMode();
    if (isCopyPickMode) cancelCopyPickMode();
    if (currentPickLedgerId) {
        cancelMapPick();
        openCoordMatchPanel();
        renderCoordMatchPanel();
    }
    
    // 确保楼栋图层开启
    if (!AppState.arcgisLayer || !AppState.arcgisLayer.getVisible()) {
        toggleBuildingsLayer();
        showToast('已自动开启楼栋图层，请继续点击房屋图斑');
    } else {
        showToast('请点击楼栋图斑拾取房屋信息');
    }
    
    isBasementPickMode = true;
    document.getElementById('btn-basement-record').classList.add('active');
    
    const overlay = document.getElementById('map-pick-overlay');
    const tip = overlay.querySelector('.map-pick-tip');
    if (tip) tip.textContent = '备案地下室落图：请点击楼栋图斑拾取房屋信息，按 ESC 取消';
    overlay.classList.add('visible');
}

/**
 * 完成地下室图斑拾取
 */
async function finishBasementPick(pixel) {
    if (isIdentifyingBuilding) {
        showToast('正在查询中，请稍候');
        return;
    }
    
    if (!AppState.arcgisLayer || !AppState.arcgisLayer.getVisible()) {
        showToast('请先开启北京市楼栋图层');
        cancelBasementPickMode();
        return;
    }
    
    const coordinate = AppState.map.getCoordinateFromPixel(pixel);
    const lonlat = ol.proj.toLonLat(coordinate);
    
    const view = AppState.map.getView();
    const extent = view.calculateExtent(AppState.map.getSize());
    const mapExtent = ol.proj.transformExtent(extent, 'EPSG:3857', 'EPSG:4326');
    const size = AppState.map.getSize();
    
    const params = new URLSearchParams({
        f: 'json',
        geometry: `${lonlat[0]},${lonlat[1]}`,
        geometryType: 'esriGeometryPoint',
        sr: '4326',
        layers: 'all',
        mapExtent: `${mapExtent[0]},${mapExtent[1]},${mapExtent[2]},${mapExtent[3]}`,
        tolerance: '5',
        imageDisplay: `${size[0]},${size[1]},96`,
        returnGeometry: 'true'
    });
    
    const url = `https://fwaq.zjw.beijing.gov.cn/feature/arcgis/rest/services/sde_ywzt_build_2000/MapServer/identify?${params.toString()}`;
    const loadingEl = document.getElementById('map-pick-loading');
    
    try {
        isIdentifyingBuilding = true;
        if (loadingEl) loadingEl.classList.add('active');
        
        const response = await fetch(url, { mode: 'cors' });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        
        const data = await response.json();
        
        if (data.results && data.results.length > 0) {
            const result = data.results[0];
            const attrs = result.attributes || {};
            
            // 高亮拾取到的房屋图斑
            if (result.geometry) {
                try {
                    const esriFormat = new ol.format.EsriJSON();
                    const geometry = esriFormat.readGeometry(result.geometry, {
                        dataProjection: 'EPSG:4326',
                        featureProjection: 'EPSG:3857'
                    });
                    const feature = new ol.Feature({ geometry: geometry });
                    AppState.buildingHighlightSource.clear();
                    AppState.buildingHighlightSource.addFeature(feature);
                } catch (geoErr) {
                    console.warn('[地下室落图] 几何解析失败:', geoErr);
                }
            }
            
            pendingBasementAttrs = attrs;
            pendingBasementCoord = [lonlat[0], lonlat[1]];
            
            // 回填并打开表单
            openBasementForm(attrs);
            cancelBasementPickMode();
        } else {
            showToast('未查询到房屋图斑，请放大后重试');
        }
    } catch (error) {
        console.warn('[地下室落图] 查询失败:', error);
        showToast('查询失败，请重试');
    } finally {
        isIdentifyingBuilding = false;
        if (loadingEl) loadingEl.classList.remove('active');
    }
}

/**
 * 取消地下室拾取模式
 */
function cancelBasementPickMode() {
    isBasementPickMode = false;
    const overlay = document.getElementById('map-pick-overlay');
    if (overlay) {
        overlay.classList.remove('visible');
        const tip = overlay.querySelector('.map-pick-tip');
        if (tip) tip.textContent = '地图拾取模式：点击地图任意位置选择坐标，按 ESC 取消';
    }
    const btn = document.getElementById('btn-basement-record');
    if (btn) btn.classList.remove('active');
    if (AppState.map) {
        AppState.map.getTargetElement().style.cursor = '';
    }
}

/**
 * 打开地下室备案表单并回填房屋信息（新增模式）
 */
function openBasementForm(attrs) {
    editingBasementId = null;
    // 恢复新增态的标题与按钮文案（可能刚从编辑态切换过来）
    const titleEl = document.querySelector('#basement-form-modal .basement-form-title');
    if (titleEl) titleEl.textContent = '地下室备案信息录入';
    const saveBtn = document.querySelector('#basement-form-modal .basement-form-btn.confirm');
    if (saveBtn) saveBtn.textContent = '保存';

    document.getElementById('bf-fwbm').value = attrs.PFHOUSEID || attrs.pfhouseid || '';
    document.getElementById('bf-ldmc').value = attrs.LDNAME || attrs.ldname || '';
    document.getElementById('bf-zl').value = attrs.ADRESS || attrs.adress || '';
    
    // 清空其他字段（支持连续录入）
    const otherFields = [
        'bf-dy', 'bf-dqcs', 'bf-hh',
        'bf-ghxkzh', 'bf-jzmj', 'bf-ghyt', 'bf-sjyt',
        'bf-cqdw_xz', 'bf-cqrmc', 'bf-cqrdh',
        'bf-gldw_xz', 'bf-glrmc', 'bf-glrdh',
        'bf-basj', 'bf-bazh', 'bf-bayt', 'bf-bayt_sm'
    ];
    otherFields.forEach(id => {
        const el = document.getElementById(id);
        if (el) el.value = '';
    });
    
    // 重置“其他”备案用途说明输入框与附件选择
    const baytSmWrap = document.getElementById('bf-bayt-sm-wrap');
    if (baytSmWrap) baytSmWrap.style.display = 'none';
    const fjInput = document.getElementById('bf-fj');
    if (fjInput) fjInput.value = '';
    pendingBasementAttachments = [];
    uploadingBasementFiles = [];
    basementFjErrors = [];
    renderBasementFjList();

    document.getElementById('basement-form-modal').classList.add('visible');
}

/**
 * 备案用途选择“其他”时，显示具体用途说明输入框
 */
function onBasementBaytChange() {
    const bayt = document.getElementById('bf-bayt').value;
    const wrap = document.getElementById('bf-bayt-sm-wrap');
    if (wrap) wrap.style.display = bayt === '其他' ? 'flex' : 'none';
}

// 当前表单已上传成功的附件 [{ name, refid }]
let pendingBasementAttachments = [];
// 正在上传中的附件 [{ name, percent, xhr, cancelled, stalled }]
let uploadingBasementFiles = [];
// 附件校验/上传的常驻错误提示（红色显示在附件列表，下次选择文件时清除）
let basementFjErrors = [];
// 单个附件大小上限 30MB，超过直接拒绝并提示用户
const MAX_ATTACHMENT_SIZE = 30 * 1024 * 1024;
// 上传超过该时长仍未完成时提醒用户，避免误以为页面卡死
const SLOW_UPLOAD_REMIND_MS = 30000;
// 上传进度长时间（10 分钟）无任何推进时自动中止，避免弱网死等
const UPLOAD_STALL_ABORT_MS = 10 * 60 * 1000;

/**
 * 附件选择后立即上传到 OSS，成功记录 refid，失败提示用户
 * 超过 30MB 的附件直接拒绝（常驻红色提示）；上传过程展示进度条，可取消
 */
async function onBasementFjChange() {
    const input = document.getElementById('bf-fj');
    if (!input || !input.files || input.files.length === 0) return;
    const files = Array.from(input.files);
    // 重置 input，允许重复选择同一文件
    input.value = '';
    // 新一轮选择时清除上次的常驻错误提示
    basementFjErrors = [];

    for (const file of files) {
        // 先校验体积：超过 30MB 立即提示，不发起上传
        if (file.size > MAX_ATTACHMENT_SIZE) {
            const msg = `附件“${file.name}”大小 ${(file.size / 1048576).toFixed(1)}MB，超过 30MB 限制，请压缩后再上传，或拆分为多个文件分别上传`;
            basementFjErrors.push(msg);
            showToast(msg);
            renderBasementFjList();
            continue;
        }
        const entry = { name: file.name, percent: 0, xhr: null, cancelled: false, stalled: false };
        uploadingBasementFiles.push(entry);
        renderBasementFjList();
        try {
            const refid = await uploadBasementAttachment(file, p => {
                entry.percent = p;
                renderBasementFjList();
            }, entry);
            pendingBasementAttachments.push({ name: file.name, refid: refid });
        } catch (e) {
            if (entry.cancelled) {
                showToast(`已取消上传附件“${file.name}”`);
            } else {
                console.error('[附件上传] 失败:', e);
                basementFjErrors.push(`附件“${file.name}”上传失败：${e.message || '网络错误'}`);
                showToast(`附件“${file.name}”上传失败：${e.message || '网络错误'}`);
            }
        }
        uploadingBasementFiles = uploadingBasementFiles.filter(x => x !== entry);
        renderBasementFjList();
    }
}

/**
 * 取消某个正在上传的附件
 */
function cancelBasementUpload(index) {
    const entry = uploadingBasementFiles[index];
    if (!entry) return;
    entry.cancelled = true;
    if (entry.xhr) entry.xhr.abort();
}

/**
 * 上传单个附件到 OSS，返回 refid
 * 用 XMLHttpRequest 以获取上传进度；支持取消；长时间未完成时提醒用户；
 * 进度 10 分钟无任何推进时自动中止，避免弱网死等
 * @param {File} file
 * @param {(percent: number) => void} onProgress 进度回调，0~1
 * @param {object} entry 上传状态对象（挂载 xhr / cancelled / stalled）
 */
function uploadBasementAttachment(file, onProgress, entry) {
    return new Promise((resolve, reject) => {
        const fd = new FormData();
        fd.append('bucketName', (typeof CONFIG !== 'undefined' && CONFIG.ossBucketName) || 'fwaq');
        fd.append('objectName', file.name);
        fd.append('fileName', file.name);
        fd.append('decompression', 'false');
        fd.append('file', file);

        const uploadUrl = (typeof CONFIG !== 'undefined' && CONFIG.ossUploadUrl) || '';
        const xhr = new XMLHttpRequest();
        let lastPercent = 0;
        let lastProgressAt = Date.now();

        // 每 30 秒检查一次：有进展则提示当前进度；10 分钟无进展则自动中止
        const slowTimer = setInterval(() => {
            if (Date.now() - lastProgressAt > UPLOAD_STALL_ABORT_MS) {
                entry.stalled = true;
                xhr.abort();
                return;
            }
            const pct = Math.round(lastPercent * 100);
            showToast(`附件“${file.name}”仍在上传中（${pct}%），网络较慢请耐心等待，也可点击附件后的 ✕ 取消上传`);
        }, SLOW_UPLOAD_REMIND_MS);

        xhr.upload.addEventListener('progress', (e) => {
            if (!e.lengthComputable) return;
            lastPercent = e.loaded / e.total;
            lastProgressAt = Date.now();
            if (onProgress) onProgress(lastPercent);
        });
        xhr.addEventListener('load', () => {
            clearInterval(slowTimer);
            let json = null;
            try { json = JSON.parse(xhr.responseText || 'null'); } catch (e) { /* 保留 json = null */ }
            if (xhr.status >= 200 && xhr.status < 300 && json && json.code === 200 && json.data && json.data.refid) {
                resolve(json.data.refid);
            } else {
                reject(new Error((json && json.message) || `上传失败（HTTP ${xhr.status}）`));
            }
        });
        xhr.addEventListener('error', () => {
            clearInterval(slowTimer);
            reject(new Error('网络错误'));
        });
        xhr.addEventListener('abort', () => {
            clearInterval(slowTimer);
            reject(new Error(entry.stalled
                ? '上传超过 10 分钟无进展，已自动中止，请压缩附件或检查网络后重试'
                : '上传已取消'));
        });
        entry.xhr = xhr;
        if (entry.cancelled) {  // 点击取消恰好落在 xhr 挂载前
            xhr.abort();
            return;
        }
        xhr.open('POST', uploadUrl);
        xhr.send(fd);
    });
}

/**
 * 渲染表单中附件上传状态列表（常驻错误 + 已上传 + 上传进度条与取消按钮）
 */
function renderBasementFjList() {
    const list = document.getElementById('bf-fj-list');
    if (!list) return;
    const errors = basementFjErrors.map(m =>
        `<div class="fj-upload-item fj-error">${escapeHtml(m)}</div>`);
    const done = pendingBasementAttachments.map(a =>
        `<div class="fj-upload-item">已上传：${escapeHtml(a.name)}</div>`);
    const uploading = uploadingBasementFiles.map((e, i) => {
        const pct = Math.round(e.percent * 100);
        return `<div class="fj-upload-item">上传中：${escapeHtml(e.name)}（${pct}%）
            <button type="button" class="fj-cancel-btn" onclick="cancelBasementUpload(${i})" title="取消上传">&#10005;</button>
            <div class="fj-progress"><div class="fj-progress-fill" style="width:${pct}%"></div></div>
        </div>`;
    });
    list.innerHTML = errors.concat(done, uploading).join('');
}

/**
 * 通过 refid 获取附件真实地址并打开
 */
async function openBasementAttachment(refid) {
    showLoading('正在获取附件...');
    try {
        const metadataUrl = ((typeof CONFIG !== 'undefined' && CONFIG.ossMetadataUrl) || '') + refid;
        const resp = await fetch(metadataUrl);
        const json = await resp.json().catch(() => null);
        hideLoading();
        if (!resp.ok || !json || json.code !== 200 || !json.data || !json.data.url) {
            throw new Error((json && json.message) || `获取附件失败（HTTP ${resp.status}）`);
        }
        window.open(json.data.url, '_blank');
    } catch (e) {
        hideLoading();
        console.error('[附件读取] 失败:', e);
        showToast(`获取附件失败：${e.message || '网络错误'}`);
    }
}

/**
 * 关闭地下室备案表单
 */
function closeBasementForm() {
    document.getElementById('basement-form-modal').classList.remove('visible');
    pendingBasementAttrs = null;
    pendingBasementCoord = null;
    editingBasementId = null;
}

/**
 * 保存地下室备案记录（新增或编辑，实时同步到服务器）
 */
async function saveBasementRecord() {
    if (savingBasement) return;
    if (!pendingBasementCoord) {
        showToast('未获取到图斑位置，请重新拾取');
        return;
    }

    // 必填校验
    const requiredChecks = [
        { id: 'bf-ldmc', name: '楼栋名称' },
        { id: 'bf-zl', name: '房屋/地下室坐落' },
        { id: 'bf-basj', name: '备案时间' },
        { id: 'bf-bazh', name: '备案证号' },
        { id: 'bf-bayt', name: '备案用途' }
    ];
    for (const check of requiredChecks) {
        const el = document.getElementById(check.id);
        if (!el || !el.value.trim()) {
            showToast(`请填写${check.name}`);
            if (el) el.focus();
            return;
        }
    }
    const baytValue = document.getElementById('bf-bayt').value.trim();
    const baytSmEl = document.getElementById('bf-bayt_sm');
    if (baytValue === '其他' && (!baytSmEl || !baytSmEl.value.trim())) {
        showToast('备案用途选择“其他”时，请填写具体的用途说明');
        if (baytSmEl) baytSmEl.focus();
        return;
    }

    // 附件仍在上传中时不允许保存，避免 refid 丢失
    if (uploadingBasementFiles.length > 0) {
        showToast('附件正在上传中，请稍候再保存');
        return;
    }

    // 编辑态：定位待编辑记录（注意 closeBasementForm 会清空 editingBasementId，先取出来）
    const editingId = editingBasementId;
    const existing = editingId ? basementRecords.find(r => r.id === editingId) : null;
    if (editingId && !existing) {
        showToast('待编辑的记录不存在，请刷新后重试');
        return;
    }

    const nowIso = new Date().toISOString();
    const record = {
        id: existing ? existing.id : 'BSM' + Date.now().toString(36).toUpperCase(),
        ywbm: existing ? (existing.ywbm || '') : '',
        fwbm: document.getElementById('bf-fwbm').value.trim(),
        // 地下室编码为 32 位 UUID，新增时自动生成，编辑时沿用原值
        dxsbm: existing && existing.dxsbm ? existing.dxsbm : generateBasementUUID(),
        ldmc: document.getElementById('bf-ldmc').value.trim(),
        zl: document.getElementById('bf-zl').value.trim(),
        dy: document.getElementById('bf-dy').value.trim(),
        dqcs: document.getElementById('bf-dqcs').value.trim(),
        hh: document.getElementById('bf-hh').value.trim(),
        ghxkzh: document.getElementById('bf-ghxkzh').value.trim(),
        jzmj: document.getElementById('bf-jzmj').value.trim(),
        ghyt: document.getElementById('bf-ghyt').value.trim(),
        sjyt: document.getElementById('bf-sjyt').value.trim(),
        cqdw_xz: document.getElementById('bf-cqdw_xz').value.trim(),
        cqrmc: document.getElementById('bf-cqrmc').value.trim(),
        cqrdh: document.getElementById('bf-cqrdh').value.trim(),
        gldw_xz: document.getElementById('bf-gldw_xz').value.trim(),
        glrmc: document.getElementById('bf-glrmc').value.trim(),
        glrdh: document.getElementById('bf-glrdh').value.trim(),
        basj: document.getElementById('bf-basj').value.trim(),
        bazh: document.getElementById('bf-bazh').value.trim(),
        bayt: baytValue,
        bayt_sm: baytValue === '其他' && baytSmEl ? baytSmEl.value.trim() : '',
        // 附件与 refid 一一对应（中文分号分隔，顺序对齐）；文件名中的分隔符替换为英文分号，避免错位
        fj: pendingBasementAttachments.map(a => a.name.replace(/；/g, ';')).join('；'),
        fjrefid: pendingBasementAttachments.map(a => a.refid).join('；'),
        lon: parseFloat(pendingBasementCoord[0].toFixed(5)),
        lat: parseFloat(pendingBasementCoord[1].toFixed(5)),
        reporter: getCurrentReporter(),
        createdAt: existing && existing.createdAt ? existing.createdAt : nowIso,
        updatedAt: nowIso
    };

    // 调服务端接口持久化；从未成功上报过的记录即使处于编辑态也仍走新增
    const op = (existing && existing.syncOp !== 'create') ? 'update' : 'create';
    let syncOk = true;
    savingBasement = true;
    try {
        const saved = op === 'update' ? await basementApiUpdate(record) : await basementApiSave(record);
        if (saved && saved.id) record.id = saved.id;
        record.syncOp = null;
    } catch (e) {
        syncOk = false;
        record.syncOp = op;
        console.warn('[地下室备案] 服务器保存失败:', e);
    } finally {
        savingBasement = false;
    }

    if (existing) {
        const idx = basementRecords.findIndex(r => r.id === editingId);
        if (idx >= 0) basementRecords[idx] = record;
    } else {
        basementRecords.push(record);
        addBasementMarker(record);
    }

    // 暂存到本地（作为服务器不可用时的兜底缓存）
    saveBasementRecordsToLocal();

    selectedBasementId = record.id;
    closeBasementForm();
    showBasementPanel();
    renderBasementList();
    if (syncOk) {
        showToast(existing ? '修改已保存到服务器' : `备案记录已保存到服务器，共 ${basementRecords.length} 条`);
    } else {
        showToast(`${existing ? '修改' : '记录'}已暂存本机，服务器保存失败；网络恢复后重新进入本功能会自动重试上报`);
    }
}

/**
 * 打开已有记录的编辑表单（位置不变，仅编辑属性与追加附件）
 */
function editBasementRecord(id) {
    const record = basementRecords.find(r => r.id === id);
    if (!record) return;
    closeBasementDetail();

    editingBasementId = id;
    pendingBasementAttrs = null;
    pendingBasementCoord = [record.lon, record.lat];

    const setVal = (elId, v) => {
        const el = document.getElementById(elId);
        if (el) el.value = v || '';
    };
    setVal('bf-fwbm', record.fwbm);
    setVal('bf-ldmc', record.ldmc);
    setVal('bf-zl', record.zl);
    setVal('bf-dy', record.dy);
    setVal('bf-dqcs', record.dqcs);
    setVal('bf-hh', record.hh);
    setVal('bf-ghxkzh', record.ghxkzh);
    setVal('bf-jzmj', record.jzmj);
    setVal('bf-ghyt', record.ghyt);
    setVal('bf-sjyt', record.sjyt);
    setVal('bf-cqdw_xz', record.cqdw_xz);
    setVal('bf-cqrmc', record.cqrmc);
    setVal('bf-cqrdh', record.cqrdh);
    setVal('bf-gldw_xz', record.gldw_xz);
    setVal('bf-glrmc', record.glrmc);
    setVal('bf-glrdh', record.glrdh);
    setVal('bf-basj', record.basj);
    setVal('bf-bazh', record.bazh);
    setVal('bf-bayt', record.bayt);
    setVal('bf-bayt_sm', record.bayt_sm);
    onBasementBaytChange();

    // 已有附件按"已上传"回填，可继续追加新附件
    const names = (record.fj || '').split('；').filter(Boolean);
    const refids = (record.fjrefid || '').split('；');
    pendingBasementAttachments = names
        .map((n, i) => ({ name: n, refid: refids[i] || '' }))
        .filter(a => a.refid);
    uploadingBasementFiles = [];
    basementFjErrors = [];
    renderBasementFjList();

    // 切换为编辑态文案
    const titleEl = document.querySelector('#basement-form-modal .basement-form-title');
    if (titleEl) titleEl.textContent = '编辑地下室备案信息';
    const saveBtn = document.querySelector('#basement-form-modal .basement-form-btn.confirm');
    if (saveBtn) saveBtn.textContent = '保存修改';

    document.getElementById('basement-form-modal').classList.add('visible');
}

/**
 * 删除一条备案记录（同步删除服务器数据）
 */
async function deleteBasementRecord(id) {
    const record = basementRecords.find(r => r.id === id);
    if (!record) return;
    if (!confirm(`确定删除备案记录「${record.ldmc || record.fwbm || id}」吗？\n\n服务器上的数据将同步删除，不可恢复！`)) return;

    // 从未成功上报的记录只存在于本机，直接移除即可
    if (record.syncOp !== 'create') {
        try {
            await basementApiDelete(record.id, getCurrentReporter());
        } catch (e) {
            console.warn('[地下室备案] 服务器删除失败:', e);
            showToast(`删除失败：${e.message}，请稍后重试`);
            return;
        }
    }

    basementRecords = basementRecords.filter(r => r.id !== id);
    removeBasementMarker(id);
    if (selectedBasementId === id) selectedBasementId = null;
    saveBasementRecordsToLocal();
    closeBasementDetail();
    renderBasementList();
    showToast('备案记录已删除');
}

/**
 * 显示地下室备案面板（带动画从左侧滑出）
 */
function showBasementPanel() {
    const panel = document.getElementById('basement-panel');
    const toggle = document.getElementById('basement-toggle');
    if (panel) {
        panel.classList.add('visible');
        panel.classList.remove('collapsed');
        basementPanelCollapsed = false;
    }
    if (toggle) {
        toggle.classList.add('visible');
        toggle.innerHTML = '&#9664;';
    }
}

/**
 * 切换地下室备案面板折叠状态
 */
function toggleBasementPanel() {
    const panel = document.getElementById('basement-panel');
    const toggle = document.getElementById('basement-toggle');
    if (!panel) return;
    
    basementPanelCollapsed = !basementPanelCollapsed;
    panel.classList.toggle('collapsed', basementPanelCollapsed);
    if (toggle) {
        toggle.innerHTML = basementPanelCollapsed ? '&#9654;' : '&#9664;';
    }
}

/**
 * 渲染地下室备案列表
 */
function renderBasementList() {
    const listEl = document.getElementById('basement-list');
    const countEl = document.getElementById('basement-count');
    
    if (countEl) countEl.textContent = `共 ${basementRecords.length} 条`;
    
    if (!listEl) return;
    
    if (basementRecords.length === 0) {
        listEl.innerHTML = '<div class="basement-empty">暂无备案记录，点击顶部“备案地下室落图”开始录入</div>';
        return;
    }
    
    listEl.innerHTML = basementRecords.slice().reverse().map(record => `
        <div class="basement-item ${selectedBasementId === record.id ? 'active' : ''}"
             data-id="${record.id}"
             onclick="selectBasementRecord('${record.id}')">
            <div class="basement-item-header">
                <div class="basement-item-title">${record.ldmc || record.fwbm || '未命名地下室'}</div>
                ${record.syncOp
                    ? '<div class="basement-item-tag" style="background:#ffebee;color:#c62828;" title="服务器保存失败，重新进入本功能时会自动重试上报">未同步</div>'
                    : '<div class="basement-item-tag">已落图</div>'}
                <button class="basement-detail-btn" onclick="event.stopPropagation(); openBasementDetail('${record.id}')">详情</button>
            </div>
            <div class="basement-item-info">
                <div>关联房屋编码：${record.fwbm || '-'}</div>
                <div>地下室编码：${record.dxsbm || '-'}</div>
                <div>坐落：${record.zl || '-'}</div>
                <div>单元/座：${record.dy || '-'} | 层数（负）：${record.dqcs || '-'} | 户号：${record.hh || '-'}</div>
            </div>
        </div>
    `).join('');
}

/**
 * 打开地下室备案详情弹窗
 */
function openBasementDetail(id) {
    const record = basementRecords.find(r => r.id === id);
    if (!record) return;
    
    // 附件：带 refid 的可点击，通过元数据接口换取真实访问地址
    const fjNames = (record.fj || '').split('；').filter(Boolean);
    const fjRefids = (record.fjrefid || '').split('；');
    const fjHtml = fjNames.length === 0 ? '' : fjNames.map((n, i) => fjRefids[i]
        ? `<a href="javascript:void(0)" onclick="openBasementAttachment('${fjRefids[i]}')">${n}</a>`
        : n).join('；');
    
    const fields = [
        { label: '业务编号', value: record.ywbm },
        { label: '关联房屋编码', value: record.fwbm },
        { label: '地下室编码', value: record.dxsbm },
        { label: '楼栋名称', value: record.ldmc },
        { label: '房屋/地下室坐落', value: record.zl, full: true },
        { label: '单元/座', value: record.dy },
        { label: '当前层数（负）', value: record.dqcs },
        { label: '户号', value: record.hh },
        { label: '建筑面积（㎡）', value: record.jzmj },
        { label: '规划许可证号', value: record.ghxkzh },
        { label: '规划用途', value: record.ghyt },
        { label: '实际用途', value: record.sjyt },
        { label: '产权单位/人性质', value: record.cqdw_xz },
        { label: '产权人名称', value: record.cqrmc },
        { label: '产权人电话', value: record.cqrdh },
        { label: '管理单位/人性质', value: record.gldw_xz },
        { label: '管理人名称', value: record.glrmc },
        { label: '管理人电话', value: record.glrdh },
        { label: '备案时间', value: record.basj },
        { label: '备案证号', value: record.bazh },
        { label: '备案用途', value: record.bayt },
        { label: '具体用途说明', value: record.bayt_sm },
        { label: '附件', value: fjHtml, full: true },
        { label: '经度', value: record.lon },
        { label: '纬度', value: record.lat },
        { label: '录入时间', value: record.createdAt ? new Date(record.createdAt).toLocaleString() : '' },
        { label: '同步状态', value: record.syncOp ? '未同步到服务器（重新进入本功能时自动重试）' : '已同步到服务器' }
    ];

    document.getElementById('basement-detail-body').innerHTML =
        '<div class="basement-detail-grid">' + fields.map(f => `
            <div class="basement-detail-item ${f.full ? 'full-width' : ''}">
                <div class="basement-detail-label">${f.label}</div>
                <div class="basement-detail-value">${f.value || '-'}</div>
            </div>
        `).join('') + '</div>';

    // 编辑 / 删除按钮接线
    document.getElementById('basement-detail-edit-btn').onclick = () => editBasementRecord(record.id);
    document.getElementById('basement-detail-delete-btn').onclick = () => deleteBasementRecord(record.id);

    document.getElementById('basement-detail-modal').classList.add('visible');
}

/**
 * 关闭地下室备案详情弹窗
 */
function closeBasementDetail() {
    document.getElementById('basement-detail-modal').classList.remove('visible');
}

/**
 * 选中某条地下室备案记录并定位
 */
function selectBasementRecord(id) {
    const record = basementRecords.find(r => r.id === id);
    if (!record) return;
    
    selectedBasementId = id;
    renderBasementList();
    
    // 高亮对应标记
    AppState.basementHighlightSource.getFeatures().forEach(f => {
        const isTarget = f.get('basementId') === id;
        f.set('selected', isTarget);
        f.changed();
    });
    
    // 飞行定位
    AppState.map.getView().animate({
        center: ol.proj.fromLonLat([record.lon, record.lat]),
        zoom: 18,
        duration: 800
    });
    
    showToast(`已定位到：${record.ldmc || record.fwbm || '地下室记录'}`);
}

/**
 * 触发地下室备案记录文件导入
 */
function importBasementRecords() {
    // 首次进入导入流程时，先恢复本地暂存的备案记录，避免被覆盖
    ensureBasementRecordsRestored();
    document.getElementById('basement-file-input').click();
}

/**
 * 处理地下室备案记录文件选择（支持导入本工具历史导出的 Excel 文件，导入后自动同步到服务器）
 */
function handleBasementFileSelect(event) {
    const file = event.target.files[0];
    if (!file) return;
    
    // 重置 input，允许重复选择同一文件
    event.target.value = '';
    
    showLoading('正在读取文件...');
    
    const reader = new FileReader();
    reader.onload = async function(e) {
        try {
            const { headers, rows } = parseExcel(e.target.result);
            if (rows.length === 0) throw new Error('文件没有数据行');
            
            // 导出的中文表头 -> 记录字段
            const headerFieldMap = {
                '业务编号': 'ywbm', '关联房屋编码': 'fwbm', '地下室编码': 'dxsbm', '楼栋名称': 'ldmc',
                '房屋/地下室坐落': 'zl', '单元/座': 'dy', '当前层数（负）': 'dqcs',
                '户号': 'hh', '规划许可证号': 'ghxkzh', '建筑面积': 'jzmj',
                '规划用途': 'ghyt', '实际用途': 'sjyt', '产权单位/人性质': 'cqdw_xz',
                '产权人名称': 'cqrmc', '产权人电话': 'cqrdh', '管理单位/人性质': 'gldw_xz',
                '管理人名称': 'glrmc', '管理人电话': 'glrdh', '备案时间': 'basj',
                '备案证号': 'bazh', '备案用途': 'bayt', '具体用途说明': 'bayt_sm', '附件': 'fj', '附件refid': 'fjrefid'
            };
            
            const lonKey = headers.find(h => h === '经度');
            const latKey = headers.find(h => h === '纬度');
            if (!lonKey || !latKey) throw new Error('文件缺少“经度”“纬度”列，无法落图');
            
            let imported = 0;
            let skipped = 0;
            const newRecords = [];
            rows.forEach((row, idx) => {
                const lon = parseFloat(row[lonKey]);
                const lat = parseFloat(row[latKey]);
                if (isNaN(lon) || isNaN(lat)) {
                    skipped++;
                    return;
                }

                const record = {
                    id: 'BSM' + Date.now().toString(36).toUpperCase() + idx,
                    lon: lon,
                    lat: lat,
                    reporter: getCurrentReporter(),
                    createdAt: new Date().toISOString()
                };
                headers.forEach(h => {
                    const field = headerFieldMap[h];
                    if (field) record[field] = String(row[h] || '').trim();
                });
                // 地下室编码缺失时后台自动生成
                if (!record.dxsbm) record.dxsbm = generateBasementUUID();

                newRecords.push(record);
                imported++;
            });

            if (imported === 0) {
                hideLoading();
                showToast('没有可导入的记录（经度/纬度为空或不合法）');
                return;
            }

            // 逐条上报服务器；失败的标记为未同步，下次进入本功能时自动重试
            showLoading('正在同步到服务器...');
            let syncFailed = 0;
            for (const record of newRecords) {
                try {
                    const saved = await basementApiSave(record);
                    if (saved && saved.id) record.id = saved.id;
                    record.syncOp = null;
                } catch (err) {
                    console.warn('[地下室导入] 服务器保存失败:', err);
                    record.syncOp = 'create';
                    syncFailed++;
                }
                basementRecords.push(record);
                addBasementMarker(record);
            }

            hideLoading();

            saveBasementRecordsToLocal();
            showBasementPanel();
            renderBasementList();
            let msg = skipped > 0
                ? `已导入 ${imported} 条记录，${skipped} 条因经纬度缺失被跳过`
                : `已导入 ${imported} 条地下室备案记录`;
            if (syncFailed > 0) msg += `，其中 ${syncFailed} 条未能同步到服务器（标记为未同步）`;
            showToast(msg);
        } catch (error) {
            hideLoading();
            console.error('[地下室导入] 失败:', error);
            showToast(error.message || '文件解析失败');
        }
    };
    reader.onerror = function() {
        hideLoading();
        showToast('文件读取失败');
    };
    reader.readAsArrayBuffer(file);
}

// 当前导入模式：house = 房屋落图（匹配房屋编码），pian = 片区落点（写入 kjwz 经纬度）
let importMode = 'house';

function importLedger() {
    if (linkLedgerId) cancelLedgerLink();
    importMode = 'house';
    document.getElementById('ledger-file-input').click();
}

function importPianLedger() {
    importMode = 'pian';
    document.getElementById('ledger-file-input').click();
}

// 当前待导入的 EXCEL 数据缓存
let pendingExcelData = null;

/**
 * 处理台账文件选择
 */
function handleLedgerFileSelect(event) {
    const file = event.target.files[0];
    if (!file) return;
    
    // 重置 input，允许重复选择同一文件
    event.target.value = '';
    
    showLoading('正在读取 EXCEL...');
    
    const reader = new FileReader();
    reader.onload = function(e) {
        try {
            const { headers, rows } = parseExcel(e.target.result);
            validateExcelColumns(headers, importMode);
            
            if (rows.length === 0) {
                throw new Error('EXCEL 没有数据行');
            }
            
            pendingExcelData = { headers, rows };
            showImportMapModal(headers);
            hideLoading();
        } catch (error) {
            hideLoading();
            console.error('[导入] 失败:', error);
            showToast(error.message || 'EXCEL 解析失败');
        }
    };
    reader.onerror = function() {
        hideLoading();
        showToast('文件读取失败');
    };
    reader.readAsArrayBuffer(file);
}

/**
 * 解析 EXCEL 文件
 */
function parseExcel(arrayBuffer) {
    const data = new Uint8Array(arrayBuffer);
    const workbook = XLSX.read(data, { type: 'array' });
    const firstSheetName = workbook.SheetNames[0];
    const worksheet = workbook.Sheets[firstSheetName];
    const json = XLSX.utils.sheet_to_json(worksheet, { header: 1, defval: '' });
    
    if (json.length < 1) {
        throw new Error('EXCEL 工作表为空');
    }
    
    const headers = json[0].map(h => String(h).trim());
    const rows = json.slice(1)
        .filter(row => row.some(cell => cell !== '' && cell !== null && cell !== undefined))
        .map(row => {
            const obj = {};
            headers.forEach((h, idx) => {
                obj[h] = row[idx] !== undefined ? row[idx] : '';
            });
            return obj;
        });
    
    return { headers, rows };
}

/**
 * 校验必填字段
 * 房屋落图需要 fwbm + kjwz；片区落点只需要 kjwz（用于回写经纬度）
 */
function validateExcelColumns(headers, mode = 'house') {
    const lowerHeaders = headers.map(h => String(h).toLowerCase());
    const missing = [];
    if (mode !== 'pian' && !lowerHeaders.includes('fwbm')) missing.push('fwbm');
    if (!lowerHeaders.includes('kjwz')) missing.push('kjwz');
    if (missing.length > 0) {
        throw new Error(`EXCEL 缺少必填字段：${missing.join('、')}`);
    }
}

/**
 * 显示字段映射弹窗
 */
function showImportMapModal(headers) {
    const addressSelect = document.getElementById('import-address-field');
    const nameSelect = document.getElementById('import-name-field');
    const regionASelect = document.getElementById('import-region-a-field');
    const regionBSelect = document.getElementById('import-region-b-field');
    addressSelect.innerHTML = '';
    nameSelect.innerHTML = '';
    regionASelect.innerHTML = '';
    regionBSelect.innerHTML = '';

    // 名称与行政区字段均可不指定
    [nameSelect, regionASelect, regionBSelect].forEach(sel => {
        const emptyOption = document.createElement('option');
        emptyOption.value = '';
        emptyOption.textContent = '-- 不指定 --';
        sel.appendChild(emptyOption);
    });

    headers.forEach(h => {
        [addressSelect, nameSelect, regionASelect, regionBSelect].forEach(sel => {
            const opt = document.createElement('option');
            opt.value = h;
            opt.textContent = h;
            sel.appendChild(opt);
        });
    });

    // 自动匹配常见字段名
    const lowerHeaders = headers.map(h => String(h).toLowerCase());
    const addressIdx = lowerHeaders.findIndex(h => h.includes('地址') || h.includes('位置'));
    const nameIdx = lowerHeaders.findIndex(h => h.includes('名称') || h.includes('名字') || h.includes('姓名'));
    const regionAIdx = lowerHeaders.findIndex(h => h.includes('街道') || h.includes('镇') || h.includes('乡') || h.includes('地区'));
    const regionBIdx = lowerHeaders.findIndex((h, i) => i !== regionAIdx && (h.includes('村') || h.includes('社区') || h.includes('居委')));

    if (addressIdx >= 0) addressSelect.value = headers[addressIdx];
    if (nameIdx >= 0) nameSelect.value = headers[nameIdx];
    if (regionAIdx >= 0) regionASelect.value = headers[regionAIdx];
    if (regionBIdx >= 0) regionBSelect.value = headers[regionBIdx];

    document.getElementById('import-map-modal').classList.add('visible');
}

/**
 * 关闭字段映射弹窗
 */
function closeImportMapModal() {
    document.getElementById('import-map-modal').classList.remove('visible');
    pendingExcelData = null;
}

/**
 * 解析空间位置字符串
 */
function parseKjwz(kjwz) {
    if (!kjwz) return null;
    const parts = String(kjwz).split(/[,，]/).map(s => parseFloat(s.trim()));
    if (parts.length >= 2 && !isNaN(parts[0]) && !isNaN(parts[1])) {
        return [parts[0], parts[1]];
    }
    return null;
}

/**
 * 确认字段映射并导入
 */
function confirmImportMap() {
    if (!pendingExcelData) return;
    
    const addressField = document.getElementById('import-address-field').value;
    if (!addressField) {
        showToast('请选择房屋地址字段');
        return;
    }
    
    const nameField = document.getElementById('import-name-field').value;
    const regionAField = document.getElementById('import-region-a-field').value;
    const regionBField = document.getElementById('import-region-b-field').value;
    const { headers, rows } = pendingExcelData;

    // 片区落点导入：目标是给 kjwz 回写经纬度
    if (importMode === 'pian') {
        const kjwzKey = headers[headers.findIndex(h => String(h).toLowerCase() === 'kjwz')];

        PianState.ledgers = rows.map((row, idx) => {
            const kjwz = String(row[kjwzKey] || '').trim();
            const coords = parseKjwz(kjwz);

            return {
                id: `PQ${String(idx + 1).padStart(4, '0')}`,
                kjwz: kjwz || '',
                lon: coords ? coords[0] : null,
                lat: coords ? coords[1] : null,
                address: String(row[addressField] || '').trim() || '-',
                name: nameField ? String(row[nameField] || '').trim() : `台账${idx + 1}`,
                regionA: regionAField ? String(row[regionAField] || '').trim() : '',
                regionB: regionBField ? String(row[regionBField] || '').trim() : '',
                raw: row  // 保留原始 EXCEL 行，用于导出保持表结构
            };
        });

        PianState.searchKeyword = '';
        PianState.currentTab = 'all';
        document.getElementById('pian-ledger-search').value = '';
        document.querySelectorAll('#pian-panel .panel-tab').forEach(t => {
            t.classList.toggle('active', t.dataset.tab === 'all');
        });

        pendingExcelData = null;
        closeImportMapModal();
        renderPianLedgerList();
        showPianPanel();
        showToast(`已导入 ${PianState.ledgers.length} 条片区台账`);
        return;
    }

    // 房屋落图导入
    const fwbmIdx = headers.findIndex(h => String(h).toLowerCase() === 'fwbm');
    const kjwzIdx = headers.findIndex(h => String(h).toLowerCase() === 'kjwz');
    const fwbmKey = headers[fwbmIdx];
    const kjwzKey = headers[kjwzIdx];
    
    AppState.ledgers = rows.map((row, idx) => {
        const fwbm = String(row[fwbmKey] || '').trim();
        const kjwz = String(row[kjwzKey] || '').trim();
        const coords = parseKjwz(kjwz);
        
        return {
            id: `IMP${String(idx + 1).padStart(4, '0')}`,
            fwbm: fwbm || undefined,
            kjwz: kjwz || undefined,
            lon: coords ? coords[0] : null,
            lat: coords ? coords[1] : null,
            address: String(row[addressField] || '').trim() || '-',
            name: nameField ? String(row[nameField] || '').trim() : `台账${idx + 1}`,
            regionA: regionAField ? String(row[regionAField] || '').trim() : '',
            regionB: regionBField ? String(row[regionBField] || '').trim() : '',
            linked: !!(fwbm || coords),
            raw: row  // 保留原始 EXCEL 行，用于导出保持表结构
        };
    });
    
    pendingExcelData = null;
    closeImportMapModal();
    renderLedgerList();
    showLedgerPanel();
    showToast(`已导入 ${AppState.ledgers.length} 条台账数据`);
}

// ============================================
// 自动匹配房屋编码（调用 Python 后端）
// ============================================

const API_BASE_URL = 'http://127.0.0.1:5000/api';

// ============================================
// 匹配完成声音提醒（WebAudio 合成，无需音频文件）
// 浏览器自动播放策略要求先有用户交互才能出声，
// 因此在登录、点击按钮及全局首次点击/按键时解锁 AudioContext
// ============================================
let matchAudioCtx = null;

/**
 * 解锁/恢复音频上下文（须在用户手势中调用）
 */
function unlockMatchAudio() {
    try {
        if (!matchAudioCtx) {
            const AC = window.AudioContext || window.webkitAudioContext;
            if (!AC) return;
            matchAudioCtx = new AC();
        }
        if (matchAudioCtx.state === 'suspended') {
            matchAudioCtx.resume();
        }
    } catch (e) {
        console.warn('[声音提醒] 音频初始化失败:', e);
    }
}

// 全局首次点击/按键时解锁音频，保证后续提示音能正常播放
['pointerdown', 'keydown'].forEach(evt =>
    document.addEventListener(evt, unlockMatchAudio, { passive: true })
);

/**
 * 播放匹配结束提示音
 * @param {boolean} success true=完成（上行三音），false=失败（下行双音）
 */
function playMatchDoneSound(success = true) {
    unlockMatchAudio();
    if (!matchAudioCtx || matchAudioCtx.state !== 'running') {
        console.warn('[声音提醒] 音频未解锁，无法播放提示音');
        return;
    }
    const notes = success ? [523.25, 659.25, 783.99] : [392.00, 311.13];
    const now = matchAudioCtx.currentTime;
    notes.forEach((freq, i) => {
        const osc = matchAudioCtx.createOscillator();
        const gain = matchAudioCtx.createGain();
        osc.type = 'sine';
        osc.frequency.value = freq;
        const t = now + i * 0.18;
        gain.gain.setValueAtTime(0.0001, t);
        gain.gain.exponentialRampToValueAtTime(0.3, t + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.5);
        osc.connect(gain).connect(matchAudioCtx.destination);
        osc.start(t);
        osc.stop(t + 0.55);
    });
}

let matchPollTimer = null;
let currentMatchResults = [];
let lastMatchProgress = null;
let matchCurrentPage = 1;
const MATCH_PAGE_SIZE = 200;
// 二次匹配（天地图 POI + 楼幢套叠）状态
let secondMatchRunning = false;
let secondMatchAborted = false;
let secondMatchProgress = { current: 0, total: 0 };
// 列表渲染节流与详情展开状态（防止高频刷新打断用户查看/复制）
let lastMatchListRenderAt = 0;
const matchExpandedDetails = new Set();

/**
 * 切换"剥离底账区名前缀"开关（菜单行点击，复选框 pointer-events 禁用，由此统一切换）
 */
function toggleStripDbDistrict() {
    const check = document.getElementById('strip-db-district-check');
    if (check) check.checked = !check.checked;
}

/**
 * 是否剥离底账地址的区名前缀（默认不剥离，用户在"房屋落图"菜单勾选后生效）
 */
function isStripDbDistrictEnabled() {
    const check = document.getElementById('strip-db-district-check');
    return !!(check && check.checked);
}

/**
 * 启动自动匹配
 */
async function startAutoMatch() {
    if (AppState.ledgers.length === 0) {
        showToast('请先导入台账数据');
        return;
    }
    
    // 只匹配没有 fwbm 的台账
    const targets = AppState.ledgers
        .filter(l => !l.fwbm)
        .map(l => ({ id: l.id, address: l.address || '' }));
    
    if (targets.length === 0) {
        showToast('所有台账已匹配房屋编码');
        return;
    }

    const stripDbDistrict = isStripDbDistrictEnabled();
    if (!confirm(`将对 ${targets.length} 条未上图台账进行地址匹配（剥离底账区名前缀：${stripDbDistrict ? '开' : '关'}），是否继续？`)) {
        return;
    }

    // 用户点击手势内解锁音频，保证匹配结束后提示音可播放
    unlockMatchAudio();
    openMatchModal();
    // 中止可能仍在进行的上一轮二次匹配
    if (secondMatchRunning) secondMatchAborted = true;
    currentMatchResults = [];
    matchExpandedDetails.clear();
    lastMatchListRenderAt = 0;
    lastMatchProgress = null;
    matchCurrentPage = 1;
    updateMatchProgress({ status: 'pending', total: targets.length, processed: 0, matched: 0, unmatched: 0, progress: 0, results: [] });
    
    try {
        const response = await fetch(`${API_BASE_URL}/match`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ addresses: targets, strip_db_district: stripDbDistrict })
        });
        
        if (!response.ok) {
            const err = await response.json();
            throw new Error(err.error || `HTTP ${response.status}`);
        }
        
        const { task_id, total } = await response.json();
        pollMatchProgress(task_id);
    } catch (error) {
        console.error('[自动匹配] 启动失败:', error);
        updateMatchProgress({ status: 'error', error: error.message, results: [] });
        document.getElementById('match-close-btn').disabled = false;
    }
}

/**
 * 轮询匹配进度
 */
function pollMatchProgress(taskId) {
    if (matchPollTimer) clearInterval(matchPollTimer);
    
    matchPollTimer = setInterval(async () => {
        try {
            const response = await fetch(`${API_BASE_URL}/match/${taskId}`);
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            
            const data = await response.json();

            if (data.status === 'completed' || data.status === 'error') {
                // 先清轮询定时器再刷新界面：updateMatchProgress 依据 matchPollTimer
                // 判断是否处于流式更新中，未清定时器时末次渲染会被节流逻辑跳过，
                // 导致列表停留在"等待匹配结果..."（任务很快完成时必现）
                clearInterval(matchPollTimer);
                matchPollTimer = null;
                document.getElementById('match-close-btn').disabled = false;
                updateMatchProgress(data, true);

                if (data.status === 'completed') {
                    // 底账匹配结束后，自动对未命中记录做二次匹配（天地图 POI + 楼幢套叠）
                    runSecondStageMatch().catch(err => {
                        console.error('[二次匹配] 执行失败:', err);
                        secondMatchRunning = false;
                        updateMatchProgress(lastMatchProgress);
                        playMatchDoneSound(false);
                    });
                } else {
                    playMatchDoneSound(false);
                }
            } else {
                updateMatchProgress(data);
            }
        } catch (error) {
            console.error('[自动匹配] 轮询失败:', error);
            clearInterval(matchPollTimer);
            matchPollTimer = null;
            updateMatchProgress({ status: 'error', error: error.message });
            document.getElementById('match-close-btn').disabled = false;
            playMatchDoneSound(false);
        }
    }, 500);
}

/**
 * 更新匹配弹窗进度
 */
function updateMatchProgress(data, forceListRender = false) {
    lastMatchProgress = data;
    const total = data.total || 0;
    const processed = data.processed || 0;
    const progress = data.progress || 0;
    const results = data.results || [];
    
    // 合并新结果并保留采纳状态与二次匹配（POI）结果
    currentMatchResults = results.map(r => {
        const existing = currentMatchResults.find(x => x.id === r.id);
        if (!existing) return { ...r, adopted: false };
        const merged = { ...r, adopted: existing.adopted };
        if (existing.secondTrace) merged.secondTrace = existing.secondTrace;
        if (existing.matchSource === 'poi') {
            Object.assign(merged, {
                matched: existing.matched,
                pfhouseid: existing.pfhouseid,
                matched_address: existing.matched_address,
                similarity: existing.similarity,
                attributes: existing.attributes,
                matchSource: existing.matchSource,
                poiName: existing.poiName,
            });
        }
        return merged;
    });

    // 排序：底账命中（按相似度降序）> 二次匹配命中 > 未命中
    const sortKey = r => r.matched ? (r.matchSource === 'poi' ? -0.5 : (r.similarity || 0)) : -1;
    currentMatchResults.sort((a, b) => sortKey(b) - sortKey(a));
    

    document.getElementById('match-progress-fill').style.width = `${progress}%`;
    const dbMatched = currentMatchResults.filter(r => r.matched && r.matchSource !== 'poi').length;
    const poiMatched = currentMatchResults.filter(r => r.matched && r.matchSource === 'poi').length;
    const unmatchedCount = currentMatchResults.filter(r => !r.matched).length;
    const secondStageText = secondMatchRunning
        ? `<span style="color:#f39c12;">二次匹配中: ${secondMatchProgress.current} / ${secondMatchProgress.total}</span>`
        : '';
    document.getElementById('match-stats').innerHTML = `
        <span>总台账: ${total}</span>
        <span>已处理: ${processed}</span>
        <span>底账命中: ${dbMatched}</span>
        <span>二次命中: ${poiMatched}</span>
        <span>未命中: ${unmatchedCount}</span>
        ${secondStageText}
    `;
    
    const listEl = document.getElementById('match-result-list');
    // 流式更新（轮询/二次匹配）期间对列表渲染做节流，且用户正在列表中选择文字时暂停重绘，
    // 避免高频 innerHTML 重建打断展开详情、选择复制等操作
    const modalMinimized = document.getElementById('match-modal').classList.contains('minimized');
    const streaming = secondMatchRunning || !!matchPollTimer;
    const renderDue = Date.now() - lastMatchListRenderAt >= 1500;
    const shouldRenderList = !modalMinimized
        && (forceListRender || !streaming || (renderDue && !hasSelectionIn(listEl)));

    if (data.status === 'error') {
        listEl.innerHTML = `<div style="text-align:center;padding:20px;color:#c62828;font-size:13px;">匹配失败：${data.error || '未知错误'}</div>`;
    } else if (shouldRenderList) {
        lastMatchListRenderAt = Date.now();
        if (currentMatchResults.length === 0) {
            listEl.innerHTML = '<div style="text-align:center;padding:20px;color:#999;font-size:13px;">等待匹配结果...</div>';
        } else {
        const pageResults = getMatchPageResults();
        
        listEl.innerHTML = pageResults.map((r) => {
            if (!r.matched) {
                const hasTrace = r.secondTrace && r.secondTrace.length > 0;
                const traceHtml = hasTrace ? `
                        <div class="match-details ${matchExpandedDetails.has(r.id) ? 'visible' : ''}" id="match-details-${r.id}">
                            <div class="match-details-title">二次匹配过程（点击收起）</div>
                            <div class="match-trace">${r.secondTrace.map(escapeHtml).join('<br>')}</div>
                        </div>` : '';
                return `
                    <div class="match-result-item">
                        <div class="match-result-status unmatched"></div>
                        <div class="match-result-main" ${hasTrace ? `onclick="toggleMatchDetails('${r.id}')" style="cursor:pointer;"` : ''}>
                            <div class="match-result-address">${r.address || '-'}</div>
                            <div class="match-result-detail">未命中${hasTrace ? '（点击查看二次匹配过程）' : ''}</div>
                            ${traceHtml}
                        </div>
                    </div>
                `;
            }
            
            const attrs = r.attributes || {};
            const attrRows = Object.entries(attrs)
                .filter(([k, v]) => v !== null && v !== undefined && v !== '')
                .map(([k, v]) => `<tr><td>${k}</td><td>${v}</td></tr>`)
                .join('');

            const isPoi = r.matchSource === 'poi';
            const detailText = isPoi
                ? `命中编码: ${r.pfhouseid || '-'} | 兴趣点: ${r.poiName || '-'}${r.matched_address ? ` | 楼幢地址: ${r.matched_address}` : ''}`
                : `命中编码: ${r.pfhouseid || '-'} | 相似度: ${(r.similarity * 100).toFixed(1)}%${r.matched_address ? ` | 匹配地址: ${r.matched_address}` : ''}`;
            const detailsTitle = isPoi ? '楼幢底图属性（点击收起）' : '房屋底账属性（点击收起）';
            const poiTraceHtml = isPoi && r.secondTrace && r.secondTrace.length > 0 ? `
                            <div class="match-details-title">二次匹配过程</div>
                            <div class="match-trace">${r.secondTrace.map(escapeHtml).join('<br>')}</div>` : '';

            return `
                <div class="match-result-item">
                    <div class="match-result-status ${isPoi ? 'poi' : 'matched'}"></div>
                    <div class="match-result-main" onclick="toggleMatchDetails('${r.id}')">
                        <div class="match-result-address">${isPoi ? '<span class="match-source-badge">天地图+楼幢</span>' : ''}${r.address || '-'}</div>
                        <div class="match-result-detail">${detailText}</div>
                        <div class="match-details ${matchExpandedDetails.has(r.id) ? 'visible' : ''}" id="match-details-${r.id}">
                            ${poiTraceHtml}
                            <div class="match-details-title">${detailsTitle}</div>
                            <table class="match-attr-table">${attrRows}</table>
                        </div>
                    </div>
                    <div class="match-result-actions">
                        <button class="match-adopt-btn ${r.adopted ? 'adopted' : ''}" 
                                onclick="event.stopPropagation(); adoptMatchResult('${r.id}')"
                                ${r.adopted ? 'disabled' : ''}>
                            ${r.adopted ? '已采纳' : '采纳'}
                        </button>
                    </div>
                </div>
            `;
        }).join('');
        }
    }

    // 更新本页采纳按钮状态
    const pageResults = getMatchPageResults();
    const hasAdoptable = pageResults.some(r => r.matched && !r.adopted);
    const adoptAllBtn = document.getElementById('match-adopt-all-btn');
    adoptAllBtn.disabled = !hasAdoptable || data.status === 'running' || data.status === 'pending';
    
    renderMatchPagination();
}

/**
 * 渲染房屋编码匹配分页
 */
function renderMatchPagination() {
    const total = currentMatchResults.length;
    const totalPages = Math.max(1, Math.ceil(total / MATCH_PAGE_SIZE));
    const paginationEl = document.getElementById('match-pagination');
    if (!paginationEl) return;
    
    if (total <= MATCH_PAGE_SIZE) {
        paginationEl.innerHTML = '';
        return;
    }
    
    paginationEl.innerHTML = `
        <button onclick="changeMatchPage(-1)" ${matchCurrentPage <= 1 ? 'disabled' : ''}>上一页</button>
        <span>第 ${matchCurrentPage}/${totalPages} 页，共 ${total} 条</span>
        <button onclick="changeMatchPage(1)" ${matchCurrentPage >= totalPages ? 'disabled' : ''}>下一页</button>
    `;
}

/**
 * 切换房屋编码匹配页码
 */
function changeMatchPage(delta) {
    const totalPages = Math.max(1, Math.ceil(currentMatchResults.length / MATCH_PAGE_SIZE));
    const newPage = matchCurrentPage + delta;
    if (newPage < 1 || newPage > totalPages) return;
    matchCurrentPage = newPage;
    updateMatchProgress(lastMatchProgress, true);
}

/**
 * 批量采纳当前页命中结果
 */
function adoptAllMatchResults() {
    const pageResults = getMatchPageResults();
    let count = 0;
    pageResults.forEach(r => {
        if (!r.matched || r.adopted) return;
        const ledger = AppState.ledgers.find(l => l.id === r.id);
        if (!ledger) return;
        ledger.fwbm = r.pfhouseid;
        ledger.linked = true;
        r.adopted = true;
        count++;
    });
    
    if (count > 0) {
        renderLedgerList();
        updateMatchProgress(lastMatchProgress, true);
        showToast(`本页采纳 ${count} 条房屋编码`);
    }
}

/**
 * 获取房屋编码匹配当前页结果
 */
function getMatchPageResults() {
    const start = (matchCurrentPage - 1) * MATCH_PAGE_SIZE;
    const end = Math.min(start + MATCH_PAGE_SIZE, currentMatchResults.length);
    return currentMatchResults.slice(start, end);
}

/**
 * 展开/收起匹配详情（记录展开状态，列表刷新后保持展开）
 */
function toggleMatchDetails(id) {
    const el = document.getElementById(`match-details-${id}`);
    if (!el) return;
    el.classList.toggle('visible');
    if (el.classList.contains('visible')) {
        matchExpandedDetails.add(id);
    } else {
        matchExpandedDetails.delete(id);
    }
}

/**
 * 判断用户当前是否正在指定容器内选择文字
 */
function hasSelectionIn(container) {
    if (!container) return false;
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) return false;
    let node = sel.anchorNode;
    if (node && node.nodeType !== 1) node = node.parentNode;
    return !!(node && container.contains(node));
}

/**
 * 最小化/还原自动匹配弹窗（最小化后可继续操作地图）
 */
function toggleMatchModalMinimize() {
    const modal = document.getElementById('match-modal');
    const btn = document.getElementById('match-min-btn');
    modal.classList.toggle('minimized');
    const minimized = modal.classList.contains('minimized');
    btn.textContent = minimized ? '▢' : '—';
    btn.title = minimized ? '还原' : '最小化';
    if (!minimized) {
        // 还原时清除拖动产生的位移，回到居中布局
        const content = modal.querySelector('.match-modal-content');
        if (content) {
            content.style.left = '';
            content.style.top = '';
        }
        // 还原时强制重绘列表，补齐最小化期间跳过的更新
        updateMatchProgress(lastMatchProgress, true);
    }
}

/**
 * 让最小化后的匹配浮条可拖动（头部为把手，限制在窗口内），
 * 避免固定浮条遮挡地图右上角菜单
 */
function initMatchModalDrag() {
    const modal = document.getElementById('match-modal');
    if (!modal) return;
    const content = modal.querySelector('.match-modal-content');
    const header = modal.querySelector('.match-modal-header');
    if (!content || !header) return;

    let dragging = false;
    let startX = 0, startY = 0, baseLeft = 0, baseTop = 0;

    header.addEventListener('pointerdown', (e) => {
        if (!modal.classList.contains('minimized')) return;
        if (e.target.closest('button')) return;  // 不拦截最小化/采纳按钮
        dragging = true;
        startX = e.clientX;
        startY = e.clientY;
        baseLeft = parseInt(content.style.left || '0', 10);
        baseTop = parseInt(content.style.top || '0', 10);
        header.setPointerCapture(e.pointerId);
        e.preventDefault();
    });

    header.addEventListener('pointermove', (e) => {
        if (!dragging) return;
        const rect = content.getBoundingClientRect();
        // style.left/top 是相对自然位置（右上角）的偏移，先换算出自然位置再夹取
        const naturalLeft = rect.left - baseLeft;
        const naturalTop = rect.top - baseTop;
        let absLeft = naturalLeft + baseLeft + (e.clientX - startX);
        let absTop = naturalTop + baseTop + (e.clientY - startY);
        absLeft = Math.min(Math.max(absLeft, 60 - rect.width), window.innerWidth - 60);
        absTop = Math.min(Math.max(absTop, 0), window.innerHeight - 40);
        content.style.left = `${absLeft - naturalLeft}px`;
        content.style.top = `${absTop - naturalTop}px`;
    });

    ['pointerup', 'pointercancel'].forEach(evt =>
        header.addEventListener(evt, () => { dragging = false; })
    );
}

initMatchModalDrag();

/**
 * 采纳单条匹配结果
 */
function adoptMatchResult(id) {
    const result = currentMatchResults.find(r => r.id === id);
    if (!result || !result.matched || result.adopted) return;
    
    const ledger = AppState.ledgers.find(l => l.id === id);
    if (!ledger) return;
    
    ledger.fwbm = result.pfhouseid;
    ledger.linked = true;
    result.adopted = true;
    
    renderLedgerList();
    updateMatchProgress(lastMatchProgress, true);
    showToast(`已采纳房屋编码：${result.pfhouseid}`);
}

/**
 * 打开匹配弹窗
 */
function openMatchModal() {
    const modal = document.getElementById('match-modal');
    modal.classList.add('visible');
    // 重新打开时还原最小化状态
    modal.classList.remove('minimized');
    const minBtn = document.getElementById('match-min-btn');
    if (minBtn) {
        minBtn.textContent = '—';
        minBtn.title = '最小化';
    }
    document.getElementById('match-close-btn').disabled = true;
    document.getElementById('match-adopt-all-btn').disabled = true;
}

/**
 * 关闭匹配弹窗
 */
function closeMatchModal() {
    document.getElementById('match-modal').classList.remove('visible');
    if (matchPollTimer) {
        clearInterval(matchPollTimer);
        matchPollTimer = null;
    }
    // 关闭弹窗时中止进行中的二次匹配
    if (secondMatchRunning) secondMatchAborted = true;
}

// ============================================
// 二次匹配（天地图 POI 搜索 + 行政区校验 + 楼幢套叠）
// ============================================

// 天地图搜索 / 楼幢套叠结果缓存：同一关键词、同一点位不重复发请求。
// 天地图 POI 与楼幢底图数据在一次工作会话内不会变化，缓存长期有效。
const tiandituSearchCache = new Map();
const buildingIdentifyCache = new Map();

/**
 * 天地图 POI 搜索（带缓存）
 */
async function searchTiandituCoordCached(keyword) {
    if (tiandituSearchCache.has(keyword)) return tiandituSearchCache.get(keyword);
    const result = await searchTiandituCoord(keyword);
    tiandituSearchCache.set(keyword, result);
    return result;
}

/**
 * 楼幢套叠查询（带缓存，同一点位的房屋编码必然唯一，可直接复用）
 */
async function queryBuildingAtPointCached(lon, lat) {
    const key = `${lon.toFixed(5)},${lat.toFixed(5)}`;
    if (buildingIdentifyCache.has(key)) return buildingIdentifyCache.get(key);
    const result = await queryBuildingAtPoint(lon, lat);
    buildingIdentifyCache.set(key, result);
    return result;
}

/**
 * 对底账未命中的记录执行二次匹配
 */
async function runSecondStageMatch() {
    const targets = currentMatchResults.filter(r => !r.matched);
    if (targets.length === 0) {
        playMatchDoneSound(true);
        showToast(`底账匹配完成：全部命中 ${currentMatchResults.length} 条，请采纳结果`);
        return;
    }

    secondMatchRunning = true;
    secondMatchAborted = false;
    secondMatchProgress = { current: 0, total: targets.length };
    showToast(`底账匹配完成，开始对 ${targets.length} 条未命中记录进行二次匹配（天地图+楼幢）...`);
    updateMatchProgress(lastMatchProgress);

    let poiMatched = 0;
    for (let i = 0; i < targets.length; i++) {
        if (secondMatchAborted) break;
        // updateMatchProgress 每次都会重建 currentMatchResults（换新对象），
        // 必须按 id 重新查找当前生效的结果对象，否则改动会写到已失效的旧对象上被丢弃
        const result = currentMatchResults.find(r => r.id === targets[i].id);
        if (!result) {
            secondMatchProgress.current = i + 1;
            continue;
        }
        const ledger = AppState.ledgers.find(l => l.id === result.id);

        try {
            if (ledger) {
                const { hit, trace } = await matchByPoiOverlay(ledger);
                result.secondTrace = trace;
                if (hit) {
                    result.matched = true;
                    result.pfhouseid = hit.pfhouseid;
                    result.matched_address = hit.matchedAddress;
                    result.similarity = null;
                    result.attributes = hit.attributes;
                    result.matchSource = 'poi';
                    result.poiName = hit.poiName;
                    poiMatched++;
                }
            }
        } catch (err) {
            console.warn(`[二次匹配] ${result.address} 失败:`, err);
            result.secondTrace = [`二次匹配异常：${err.message}`];
        }

        secondMatchProgress.current = i + 1;
        updateMatchProgress(lastMatchProgress);
        // 控制请求频率，避免触发天地图/楼幢服务限流
        if (i < targets.length - 1) await sleep(200);
    }

    secondMatchRunning = false;
    updateMatchProgress(lastMatchProgress);
    if (secondMatchAborted) {
        showToast(`二次匹配已取消，命中 ${poiMatched} 条，请采纳结果`);
    } else {
        playMatchDoneSound(true);
        showToast(`二次匹配完成：天地图命中 ${poiMatched} 条，仍未匹配 ${targets.length - poiMatched} 条，请采纳结果`);
    }
}

/**
 * 天地图 POI 搜索 + 楼幢套叠，匹配单条台账
 * 返回 { hit, trace }：hit 命中时为 { pfhouseid, matchedAddress, attributes, poiName }，否则为 null；
 * trace 为逐条匹配过程记录（字符串数组），无论命中与否都有
 */
async function matchByPoiOverlay(ledger) {
    const trace = [];
    const queries = buildAddressQueries(ledger.address || '');
    if (queries.length === 0) {
        trace.push('地址为空，未生成有效搜索词');
        return { hit: null, trace };
    }

    const regionDesc = [ledger.regionA, ledger.regionB].filter(v => v && String(v).trim()).join(' / ');

    for (let i = 0; i < queries.length; i++) {
        const q = queries[i];
        let candidates = [];
        const searchFromCache = tiandituSearchCache.has(q);
        try {
            candidates = await searchTiandituCoordCached(q);
        } catch (err) {
            trace.push(`搜索词「${q}」：天地图请求失败（${err.message}）`);
            continue;
        }
        if (candidates.length === 0) {
            trace.push(`搜索词「${q}」：天地图无候选点${searchFromCache ? '（缓存）' : ''}`);
        } else {
            trace.push(`搜索词「${q}」：${candidates.length} 个候选点${searchFromCache ? '（缓存）' : ''}`);
        }

        for (const c of candidates) {
            if (secondMatchAborted) return { hit: null, trace };
            const label = `候选「${c.name || '未知'}」(${c.lon.toFixed(5)}, ${c.lat.toFixed(5)})`;

            // 与楼幢底图套叠，取压盖到的房屋
            let building = null;
            try {
                building = await queryBuildingAtPointCached(c.lon, c.lat);
            } catch (err) {
                trace.push(`${label} → 楼幢查询失败（${err.message}）`);
                continue;
            }
            if (!building || !building.attributes) {
                trace.push(`${label} → 未压盖到楼幢`);
                continue;
            }
            const pfhouseid = String(building.attributes.PFHOUSEID || '').trim();
            if (!pfhouseid) {
                trace.push(`${label} → 压盖楼幢「${building.attributes.ADRESS || '-'}」无房屋编码`);
                continue;
            }
            // 行政区校验：指定了 A/B 字段时，压盖楼幢的街道/地址须命中其一，防止点偏离太远
            if (!regionMatchesLedger(ledger, building.attributes)) {
                trace.push(`${label} → 行政区校验不通过（楼幢街道：${building.attributes.JDNAME || '-'}，要求：${regionDesc}）`);
                continue;
            }
            trace.push(`${label} → ✓ 命中楼幢「${building.attributes.ADRESS || '-'}」，编码 ${pfhouseid}`);
            return {
                hit: {
                    pfhouseid,
                    matchedAddress: building.attributes.ADRESS || c.address || '',
                    attributes: building.attributes,
                    poiName: c.name || '',
                },
                trace
            };
        }
        if (i < queries.length - 1) await sleep(150);
    }
    trace.push('所有搜索词与候选点均未通过，保持未匹配');
    return { hit: null, trace };
}

/**
 * 在指定坐标处查询楼幢底图（ArcGIS identify），返回 { attributes, geometry } 或 null
 */
async function queryBuildingAtPoint(lon, lat) {
    const delta = 0.005;
    const params = new URLSearchParams({
        f: 'json',
        geometry: `${lon},${lat}`,
        geometryType: 'esriGeometryPoint',
        sr: '4326',
        layers: 'all',
        mapExtent: `${lon - delta},${lat - delta},${lon + delta},${lat + delta}`,
        tolerance: '3',
        imageDisplay: '400,400,96',
        returnGeometry: 'false'
    });
    const url = `https://fwaq.zjw.beijing.gov.cn/feature/arcgis/rest/services/sde_ywzt_build_2000/MapServer/identify?${params.toString()}`;

    const response = await fetch(url, { mode: 'cors' });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json();

    if (data.results && data.results.length > 0) {
        return {
            attributes: data.results[0].attributes || {},
            geometry: data.results[0].geometry || null
        };
    }
    return null;
}

/**
 * 规范化行政区名称（去掉街道/镇/乡/村/社区等后缀，便于包含匹配）
 */
function normalizeRegionName(name) {
    return String(name || '')
        .trim()
        .replace(/(街道办事处|街道|地区|民族乡|镇|乡|村|社区|居委会)$/g, '');
}

/**
 * 校验楼幢属性是否落在台账指定的行政区（A/B 字段）内
 * 未指定 A/B 字段时不做校验，直接通过
 */
function regionMatchesLedger(ledger, buildingAttrs) {
    const candidates = [ledger.regionA, ledger.regionB]
        .map(v => String(v || '').trim())
        .filter(v => v.length > 0);
    if (candidates.length === 0) return true;

    const haystack = `${buildingAttrs.JDNAME || ''} ${buildingAttrs.ADRESS || ''}`;
    return candidates.some(v => {
        if (haystack.includes(v)) return true;
        const norm = normalizeRegionName(v);
        return norm.length >= 2 && haystack.includes(norm);
    });
}

// ============================================
// 坐标匹配（天地图 POI 搜索 + 地图拾取）
// ============================================

let coordMatchItems = [];
let currentPickLedgerId = null;
let isCopyPickMode = false;
let isHouseCodePickMode = false;
let isIdentifyingBuilding = false;
let coordCurrentPage = 1;
const COORD_PAGE_SIZE = 300;

/**
 * 启动坐标匹配
 */
function startCoordMatch() {
    if (AppState.ledgers.length === 0) {
        showToast('请先导入台账数据');
        return;
    }
    
    // 未上图台账：无 fwbm 且无 kjwz
    const targets = AppState.ledgers.filter(l => !l.fwbm && !l.kjwz);
    if (targets.length === 0) {
        showToast('没有需要匹配坐标的未上图台账');
        return;
    }
    
    coordMatchItems = targets.map(ledger => ({
        ledgerId: ledger.id,
        query: ledger.address || '',
        candidates: [],
        selectedIndex: -1,
        searching: false,
        resolved: false
    }));
    
    coordCurrentPage = 1;
    openCoordMatchPanel();
    renderCoordMatchPanel();
}

function openCoordMatchPanel() {
    document.getElementById('coord-match-panel').classList.add('visible');
}

function closeCoordMatchPanel() {
    document.getElementById('coord-match-panel').classList.remove('visible');
    if (!currentPickLedgerId) {
        coordMatchItems = [];
    }
}

/**
 * 渲染坐标匹配侧栏
 */
function renderCoordMatchPanel() {
    const listEl = document.getElementById('coord-match-list');
    
    if (coordMatchItems.length === 0) {
        listEl.innerHTML = '<div style="text-align:center;padding:40px 20px;color:#999;">暂无未上图台账</div>';
        return;
    }
    
    const start = (coordCurrentPage - 1) * COORD_PAGE_SIZE;
    const pageItems = getCoordPageItems();
    
    listEl.innerHTML = pageItems.map((item, pageIdx) => {
        const idx = start + pageIdx;
        const ledger = AppState.ledgers.find(l => l.id === item.ledgerId);
        if (!ledger) return '';
        
        const resolvedClass = item.resolved ? 'resolved' : '';
        const statusText = item.resolved ? `已匹配坐标：${ledger.lon?.toFixed(5)}, ${ledger.lat?.toFixed(5)}` : '';
        
        let candidatesHtml = '';
        if (item.searching) {
            candidatesHtml = '<div style="padding:10px;color:#667eea;font-size:12px;">搜索中...</div>';
        } else if (item.candidates.length > 0) {
            const matchedTip = item.lastMatchedQuery && item.lastMatchedQuery !== item.query
                ? `<div style="padding:5px 10px;color:#28a745;font-size:12px;">已自动使用关键词“${escapeHtml(item.lastMatchedQuery)}”匹配</div>`
                : '';
            candidatesHtml = `
                ${matchedTip}
                <div class="coord-candidates">
                    ${item.candidates.map((c, cidx) => `
                        <div class="coord-candidate ${item.selectedIndex === cidx ? 'selected' : ''}" 
                             onclick="selectCoordCandidate(${idx}, ${cidx})">
                            <input type="radio" class="coord-candidate-radio" 
                                   ${item.selectedIndex === cidx ? 'checked' : ''} 
                                   onclick="event.stopPropagation(); selectCoordCandidate(${idx}, ${cidx})">
                            <div class="coord-candidate-info">
                                <div class="coord-candidate-name">${c.name || '未知地点'}</div>
                                <div class="coord-candidate-address">${c.address || '-'}</div>
                                <div class="coord-candidate-coord">坐标: ${c.lon.toFixed(5)}, ${c.lat.toFixed(5)}</div>
                            </div>
                            <button class="coord-locate-btn" onclick="event.stopPropagation(); flyToCoord(${c.lon}, ${c.lat})" title="定位到地图">&#128205;</button>
                        </div>
                    `).join('')}
                </div>
                <button class="coord-match-adopt-btn" 
                        onclick="adoptCoordCandidate(${idx})"
                        ${item.selectedIndex < 0 || item.resolved ? 'disabled' : ''}>
                    ${item.resolved ? '已采纳' : '采纳坐标'}
                </button>
            `;
        } else if (!item.searching && item.query && !item.resolved) {
            candidatesHtml = '<div style="padding:10px;color:#999;font-size:12px;">未搜索到候选坐标，可尝试修改关键词或点击“地图拾取”</div>';
        }
        
        return `
            <div class="coord-match-item ${resolvedClass}" id="coord-item-${idx}">
                <div class="coord-match-item-header">
                    <input type="text" class="coord-match-input" 
                           id="coord-query-${idx}" 
                           value="${escapeHtml(item.query)}" 
                           placeholder="输入地址关键词..."
                           oninput="updateCoordQuery(${idx}, this.value)"
                           ${item.resolved ? 'disabled' : ''}>
                    <div class="coord-match-item-actions">
                        <button class="coord-match-small-btn search" 
                                onclick="searchCoordForItem(${idx})"
                                ${item.searching || item.resolved ? 'disabled' : ''}>搜索</button>
                        <button class="coord-match-small-btn pick" 
                                onclick="startMapPick('${item.ledgerId}')"
                                ${item.resolved ? 'disabled' : ''}>地图拾取</button>
                    </div>
                </div>
                ${statusText ? `<div class="coord-match-status" onclick="flyToCoord(${ledger.lon}, ${ledger.lat})" style="cursor:pointer;" title="点击定位到地图">${statusText}</div>` : ''}
                ${candidatesHtml}
            </div>
        `;
    }).join('');
    
    // 更新本页采纳按钮状态
    const pageItemsForAdopt = getCoordPageItems();
    const hasAdoptableCoord = pageItemsForAdopt.some(i => !i.resolved && i.selectedIndex >= 0);
    document.getElementById('coord-batch-adopt-btn').disabled = !hasAdoptableCoord;
    
    renderCoordPagination();
}

/**
 * 渲染坐标匹配分页
 */
function renderCoordPagination() {
    const total = coordMatchItems.length;
    const totalPages = Math.max(1, Math.ceil(total / COORD_PAGE_SIZE));
    const paginationEl = document.getElementById('coord-pagination');
    if (!paginationEl) return;
    
    if (total <= COORD_PAGE_SIZE) {
        paginationEl.innerHTML = '';
        return;
    }
    
    paginationEl.innerHTML = `
        <button onclick="changeCoordPage(-1)" ${coordCurrentPage <= 1 ? 'disabled' : ''}>上一页</button>
        <span>第 ${coordCurrentPage}/${totalPages} 页，共 ${total} 条</span>
        <button onclick="changeCoordPage(1)" ${coordCurrentPage >= totalPages ? 'disabled' : ''}>下一页</button>
    `;
}

/**
 * 切换坐标匹配页码
 */
function changeCoordPage(delta) {
    const totalPages = Math.max(1, Math.ceil(coordMatchItems.length / COORD_PAGE_SIZE));
    const newPage = coordCurrentPage + delta;
    if (newPage < 1 || newPage > totalPages) return;
    coordCurrentPage = newPage;
    renderCoordMatchPanel();
}

function escapeHtml(text) {
    const div = document.createElement('div');
    div.textContent = text;
    return div.innerHTML;
}

/**
 * 飞行定位到指定坐标
 */
function flyToCoord(lon, lat) {
    if (!AppState.map || isNaN(lon) || isNaN(lat)) return;
    AppState.highlightSource.clear();
    AppState.highlightSource.addFeature(new ol.Feature({
        geometry: new ol.geom.Point(ol.proj.fromLonLat([lon, lat]))
    }));
    AppState.map.getView().animate({
        center: ol.proj.fromLonLat([lon, lat]),
        zoom: 18,
        duration: 800
    });
}

/**
 * 同步输入框内容到状态
 */
function updateCoordQuery(idx, value) {
    const item = coordMatchItems[idx];
    if (item) item.query = value;
}

/**
 * 根据地址生成多级搜索关键词（从完整地址逐级降级到小区名）
 * @param {string} address
 * @returns {string[]}
 */
function buildAddressQueries(address) {
    if (!address) return [];
    const raw = address.trim().replace(/\s+/g, ' ');
    if (!raw) return [];

    const queries = [raw];

    // 1. 去掉楼栋、单元、门牌号、楼层、房间号等天地图通常不收录的细粒度信息
    let simplified = raw
        .replace(/\d+号楼\d+单元?/g, '')
        .replace(/\d+栋\d+单元?/g, '')
        .replace(/[一二三四五六七八九十百]+号楼/g, '')
        .replace(/[一二三四五六七八九十百]+单元/g, '')
        .replace(/\d+单元/g, '')
        .replace(/\d+层/g, '')
        .replace(/\d+室/g, '')
        .replace(/\d+号/g, '')
        .replace(/\s+/g, ' ')
        .trim();
    if (simplified && simplified !== raw) {
        queries.push(simplified);
    }

    // 2. 提取行政区划
    const districtMatch = simplified.match(/^([^区]{1,8}区)/);
    const streetMatch = simplified.match(/([^区]{1,8}(?:街道|镇|乡))/);

    // 3. 去掉行政区划后提取核心 POI 名（小区、社区、村、园、苑、里、公寓、大厦等）
    let poiSource = simplified;
    if (districtMatch) {
        poiSource = poiSource.replace(districtMatch[0], '').trim();
    }
    if (streetMatch) {
        poiSource = poiSource.replace(streetMatch[0], '').trim();
    }

    const poiMatch = poiSource.match(/^([^\s,，]+(?:小区|社区|村|园|苑|里|公寓|大厦|大楼|广场|城|郡|府|墅|院)(?:东区|西区|南区|北区|一期|二期|三期|四期|五期)?)/);
    if (poiMatch) {
        const poiName = poiMatch[1];
        if (!queries.includes(poiName)) {
            queries.push(poiName);
        }

        // 4. 区 + 小区名，避免同名小区
        if (districtMatch) {
            const districtPoi = districtMatch[1] + poiName;
            if (!queries.includes(districtPoi)) {
                queries.push(districtPoi);
            }
        }
    }

    return [...new Set(queries)].filter(q => q.length >= 2);
}

/**
 * 单条搜索天地图坐标
 */
async function searchCoordForItem(idx, skipRender = false) {
    const item = coordMatchItems[idx];
    const input = document.getElementById(`coord-query-${idx}`);
    const query = input ? input.value.trim() : item.query.trim();
    if (!query) {
        showToast('请输入地址关键词');
        return;
    }
    
    item.query = query;
    item.searching = true;
    item.candidates = [];
    item.selectedIndex = -1;
    if (!skipRender) renderCoordMatchPanel();
    
    try {
        const queries = buildAddressQueries(query);
        let finalCandidates = [];
        let matchedQuery = '';

        for (let i = 0; i < queries.length; i++) {
            const q = queries[i];
            const candidates = await searchTiandituCoord(q);
            if (candidates.length > 0) {
                finalCandidates = candidates.map(c => ({
                    ...c,
                    matchedQuery: q
                }));
                matchedQuery = q;
                break;
            }
            // 避免触发天地图频率限制
            if (i < queries.length - 1) await sleep(150);
        }

        item.candidates = finalCandidates;
        item.selectedIndex = finalCandidates.length > 0 ? 0 : -1;
        item.lastMatchedQuery = matchedQuery;
    } catch (error) {
        console.error('[坐标匹配] 搜索失败:', error);
        showToast('搜索失败：' + error.message);
    } finally {
        item.searching = false;
        if (!skipRender) renderCoordMatchPanel();
    }
}

/**
 * 自动匹配并采纳所有未上图台账坐标
 */
async function autoMatchAndAdoptAll() {
    const targets = coordMatchItems.filter(i => !i.resolved);
    if (targets.length === 0) {
        showToast('没有需要自动匹配的未上图台账');
        return;
    }
    
    const autoBtn = document.getElementById('coord-auto-match-btn');
    const searchBtn = document.getElementById('coord-batch-search-btn');
    autoBtn.disabled = true;
    if (searchBtn) searchBtn.disabled = true;
    
    const total = targets.length;
    let matched = 0;
    let unmatched = 0;
    
    showAutoMatchProgress(total, 0);
    
    for (let i = 0; i < targets.length; i++) {
        const item = targets[i];
        const idx = coordMatchItems.indexOf(item);
        
        updateAutoMatchProgress(total, i + 1);
        
        await searchCoordForItem(idx, true);
        
        if (item.candidates.length > 0 && !item.resolved) {
            const candidate = item.candidates[0];
            const ledger = AppState.ledgers.find(l => l.id === item.ledgerId);
            if (ledger && candidate) {
                const lon = parseFloat(candidate.lon.toFixed(5));
                const lat = parseFloat(candidate.lat.toFixed(5));
                ledger.kjwz = `${lon},${lat}`;
                ledger.lon = lon;
                ledger.lat = lat;
                ledger.linked = true;
                item.resolved = true;
                matched++;
            }
        } else {
            unmatched++;
        }
        
        // 避免触发天地图频率限制
        if (i < targets.length - 1) await sleep(200);
    }
    
    hideAutoMatchProgress();
    
    renderLedgerList();
    renderCoordMatchPanel();
    
    autoBtn.disabled = false;
    
    showToast(`自动匹配完成：${matched} 条成功，${unmatched} 条未匹配，请手动处理未匹配项`);
}

/**
 * 显示自动匹配进度
 */
function showAutoMatchProgress(total, current) {
    const el = document.getElementById('coord-match-progress');
    if (!el) return;
    el.style.display = 'block';
    updateAutoMatchProgress(total, current);
}

/**
 * 更新自动匹配进度
 */
function updateAutoMatchProgress(total, current) {
    const textEl = document.getElementById('coord-progress-text');
    const fillEl = document.getElementById('coord-progress-fill');
    if (textEl) textEl.textContent = `自动匹配中：${current} / ${total}`;
    if (fillEl) fillEl.style.width = `${(current / total) * 100}%`;
}

/**
 * 隐藏自动匹配进度
 */
function hideAutoMatchProgress() {
    const el = document.getElementById('coord-match-progress');
    if (el) el.style.display = 'none';
}

/**
 * 批量搜索当前页未上图台账坐标
 */
async function batchSearchCoords() {
    const pageItems = getCoordPageItems();
    const pending = pageItems.filter(i => !i.resolved && !i.searching);
    if (pending.length === 0) {
        showToast('当前页没有待搜索的台账');
        return;
    }
    
    document.getElementById('coord-batch-search-btn').disabled = true;
    
    for (let i = 0; i < pending.length; i++) {
        const idx = coordMatchItems.indexOf(pending[i]);
        await searchCoordForItem(idx);
        // 避免触发天地图频率限制
        if (i < pending.length - 1) await sleep(150);
    }
    
    document.getElementById('coord-batch-search-btn').disabled = false;
    showToast('本页坐标搜索完成');
}

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * 调用天地图 POI 搜索接口
 */
async function searchTiandituCoord(keyword) {
    // 限制在北京范围内搜索
    const mapBound = BEIJING_BOUNDS.toMapBound();
    
    let key = TiandituKeyManager.getCurrentKey();
    key = TiandituKeyManager.recordUsage(key);
    
    const postStr = JSON.stringify({
        keyWord: keyword,
        level: 12,
        mapBound: mapBound,
        queryType: 1,
        start: 0,
        count: 3
    });
    
    const url = `https://api.tianditu.gov.cn/v2/search?postStr=${encodeURIComponent(postStr)}&type=query&tk=${key}`;
    
    const response = await fetch(url, { mode: 'cors' });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    
    const data = await response.json();
    const pois = data.pois || [];
    
    return pois.map(poi => {
        const center = parseTiandituPoint(poi.point || poi.lonlat);
        return {
            name: poi.name || '未知地点',
            address: poi.address || '',
            lon: center ? center[0] : null,
            lat: center ? center[1] : null
        };
    }).filter(c => c.lon !== null && c.lat !== null && isInBeijing(c.lon, c.lat)).slice(0, 3);
}

/**
 * 选择候选坐标
 */
function selectCoordCandidate(itemIdx, candidateIdx) {
    const item = coordMatchItems[itemIdx];
    if (!item || item.resolved) return;
    item.selectedIndex = candidateIdx;
    renderCoordMatchPanel();
}

/**
 * 采纳选中的候选坐标
 */
function adoptCoordCandidate(itemIdx) {
    const item = coordMatchItems[itemIdx];
    if (!item || item.resolved || item.selectedIndex < 0) return;
    
    const candidate = item.candidates[item.selectedIndex];
    const ledger = AppState.ledgers.find(l => l.id === item.ledgerId);
    if (!ledger || !candidate) return;
    
    const lon = parseFloat(candidate.lon.toFixed(5));
    const lat = parseFloat(candidate.lat.toFixed(5));
    ledger.kjwz = `${lon},${lat}`;
    ledger.lon = lon;
    ledger.lat = lat;
    ledger.linked = true;
    item.resolved = true;
    
    renderLedgerList();
    renderCoordMatchPanel();
    showToast(`已采纳坐标：${candidate.lon.toFixed(5)}, ${candidate.lat.toFixed(5)}`);
}

/**
 * 批量采纳当前页已选中的坐标
 */
function adoptAllCoords() {
    const pageItems = getCoordPageItems();
    let count = 0;
    pageItems.forEach(item => {
        if (item.resolved || item.selectedIndex < 0) return;
        const candidate = item.candidates[item.selectedIndex];
        const ledger = AppState.ledgers.find(l => l.id === item.ledgerId);
        if (!ledger || !candidate) return;
        
        const lon = parseFloat(candidate.lon.toFixed(5));
        const lat = parseFloat(candidate.lat.toFixed(5));
        ledger.kjwz = `${lon},${lat}`;
        ledger.lon = lon;
        ledger.lat = lat;
        ledger.linked = true;
        item.resolved = true;
        count++;
    });
    
    if (count > 0) {
        renderLedgerList();
        renderCoordMatchPanel();
        showToast(`本页采纳 ${count} 条坐标`);
    }
}

/**
 * 获取坐标匹配当前页条目
 */
function getCoordPageItems() {
    const start = (coordCurrentPage - 1) * COORD_PAGE_SIZE;
    const end = Math.min(start + COORD_PAGE_SIZE, coordMatchItems.length);
    return coordMatchItems.slice(start, end);
}

/**
 * 开始地图拾取
 */
function startMapPick(ledgerId) {
    if (linkLedgerId) cancelLedgerLink();
    currentPickLedgerId = ledgerId;
    document.getElementById('map-pick-overlay').classList.add('visible');
    showToast('请在地图上点击选择坐标，按 ESC 取消');
}

/**
 * 完成地图拾取
 */
function finishMapPick(lon, lat) {
    const ledger = AppState.ledgers.find(l => l.id === currentPickLedgerId);
    if (ledger) {
        const roundedLon = parseFloat(lon.toFixed(5));
        const roundedLat = parseFloat(lat.toFixed(5));
        ledger.kjwz = `${roundedLon},${roundedLat}`;
        ledger.lon = roundedLon;
        ledger.lat = roundedLat;
        ledger.linked = true;
        
        const item = coordMatchItems.find(i => i.ledgerId === currentPickLedgerId);
        if (item) {
            item.resolved = true;
            item.candidates = [{
                name: '地图拾取',
                address: ledger.address || '',
                lon: roundedLon,
                lat: roundedLat
            }];
            item.selectedIndex = 0;
        }
        
        renderLedgerList();
        showToast(`已拾取坐标：${roundedLon.toFixed(5)}, ${roundedLat.toFixed(5)}`);
    }
    
    cancelMapPick();
    openCoordMatchPanel();
    renderCoordMatchPanel();
}

/**
 * 取消地图拾取
 */
function cancelMapPick() {
    currentPickLedgerId = null;
    document.getElementById('map-pick-overlay').classList.remove('visible');
}

/**
 * 切换坐标复制到剪贴板模式
 */
function toggleCopyPickMode() {
    if (isCopyPickMode) {
        cancelCopyPickMode();
        return;
    }
    // 如果正在执行台账地图拾取，先取消
    if (currentPickLedgerId) {
        cancelMapPick();
        openCoordMatchPanel();
        renderCoordMatchPanel();
    }
    startCopyPickMode();
}

/**
 * 开始坐标拾取模式
 */
function startCopyPickMode() {
    if (linkLedgerId) cancelLedgerLink();
    isCopyPickMode = true;
    const overlay = document.getElementById('map-pick-overlay');
    overlay.querySelector('.map-pick-tip').textContent = '坐标拾取模式：点击地图拾取坐标并自动复制到剪贴板，按 ESC 取消';
    overlay.classList.add('visible');
    document.getElementById('btn-copy-coord').classList.add('active');
    showToast('点击地图任意位置，坐标将自动复制到剪贴板');
}

/**
 * 完成坐标拾取
 */
async function finishCopyPickMode(lon, lat) {
    const roundedLon = parseFloat(lon.toFixed(5));
    const roundedLat = parseFloat(lat.toFixed(5));
    const coordText = `${roundedLon},${roundedLat}`;
    
    try {
        await copyToClipboard(coordText);
        // 高亮显示拾取点
        AppState.highlightSource.clear();
        AppState.highlightSource.addFeature(new ol.Feature({
            geometry: new ol.geom.Point(ol.proj.fromLonLat([roundedLon, roundedLat]))
        }));
        showToast(`已拾取坐标：${coordText}（已复制到剪贴板）`);
    } catch (error) {
        console.error('[坐标拾取] 复制失败:', error);
        showToast('复制失败，请手动复制');
    } finally {
        cancelCopyPickMode();
    }
}

/**
 * 取消坐标拾取模式
 */
function cancelCopyPickMode() {
    isCopyPickMode = false;
    const overlay = document.getElementById('map-pick-overlay');
    overlay.classList.remove('visible');
    overlay.querySelector('.map-pick-tip').textContent = '地图拾取模式：点击地图任意位置选择坐标，按 ESC 取消';
    document.getElementById('btn-copy-coord').classList.remove('active');
    if (AppState.map) {
        AppState.map.getTargetElement().style.cursor = '';
    }
}

/**
 * 切换房屋编码拾取模式
 */
function toggleHouseCodePickMode() {
    if (isHouseCodePickMode) {
        cancelHouseCodePickMode();
        return;
    }
    // 如果正在执行其他地图拾取，先取消
    if (isCopyPickMode) {
        cancelCopyPickMode();
    }
    if (currentPickLedgerId) {
        cancelMapPick();
        openCoordMatchPanel();
        renderCoordMatchPanel();
    }
    startHouseCodePickMode();
}

/**
 * 开始房屋编码拾取模式
 */
function startHouseCodePickMode() {
    if (linkLedgerId) cancelLedgerLink();
    isHouseCodePickMode = true;
    const overlay = document.getElementById('map-pick-overlay');
    overlay.querySelector('.map-pick-tip').textContent = '房屋编码拾取模式：点击楼栋图斑拾取房屋编码并复制到剪贴板，按 ESC 取消';
    overlay.classList.add('visible');
    document.getElementById('btn-house-code').classList.add('active');
    showToast('点击楼栋图斑，房屋编码将自动复制到剪贴板');
}

/**
 * 完成房屋编码拾取
 */
async function finishHouseCodePickMode(pixel) {
    if (isIdentifyingBuilding) {
        showToast('正在查询中，请稍候');
        return;
    }
    
    if (!AppState.arcgisLayer || !AppState.arcgisLayer.getVisible()) {
        showToast('请先开启北京市楼栋图层');
        cancelHouseCodePickMode();
        return;
    }
    
    const coordinate = AppState.map.getCoordinateFromPixel(pixel);
    const lonlat = ol.proj.toLonLat(coordinate);
    
    const view = AppState.map.getView();
    const extent = view.calculateExtent(AppState.map.getSize());
    const mapExtent = ol.proj.transformExtent(extent, 'EPSG:3857', 'EPSG:4326');
    const size = AppState.map.getSize();
    
    const params = new URLSearchParams({
        f: 'json',
        geometry: `${lonlat[0]},${lonlat[1]}`,
        geometryType: 'esriGeometryPoint',
        sr: '4326',
        layers: 'all',
        mapExtent: `${mapExtent[0]},${mapExtent[1]},${mapExtent[2]},${mapExtent[3]}`,
        tolerance: '5',
        imageDisplay: `${size[0]},${size[1]},96`,
        returnGeometry: 'true'
    });
    
    const url = `https://fwaq.zjw.beijing.gov.cn/feature/arcgis/rest/services/sde_ywzt_build_2000/MapServer/identify?${params.toString()}`;
    
    const loadingEl = document.getElementById('map-pick-loading');
    
    try {
        isIdentifyingBuilding = true;
        if (loadingEl) loadingEl.classList.add('active');
        
        const response = await fetch(url, { mode: 'cors' });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        
        const data = await response.json();
        
        if (data.results && data.results.length > 0) {
            const result = data.results[0];
            
            // 高亮拾取到的房屋图斑，短暂闪烁后清除
            if (result.geometry) {
                try {
                    const esriFormat = new ol.format.EsriJSON();
                    const geometry = esriFormat.readGeometry(result.geometry, {
                        dataProjection: 'EPSG:4326',
                        featureProjection: 'EPSG:3857'
                    });
                    const feature = new ol.Feature({ geometry: geometry });
                    AppState.buildingHighlightSource.clear();
                    AppState.buildingHighlightSource.addFeature(feature);
                    setTimeout(() => {
                        AppState.buildingHighlightSource.clear();
                    }, 1200);
                } catch (geoErr) {
                    console.warn('[房屋编码拾取] 几何解析失败:', geoErr);
                }
            }
            
            const pfhouseid = result.attributes?.PFHOUSEID;
            if (pfhouseid !== null && pfhouseid !== undefined && String(pfhouseid).trim() !== '') {
                const codeText = String(pfhouseid).trim();
                await copyToClipboard(codeText);
                showToast(`房屋编码已复制：${codeText}`);
            } else {
                showToast('未获取到房屋编码');
            }
        } else {
            showToast('未查询到房屋图斑');
        }
    } catch (error) {
        console.warn('[房屋编码拾取] 查询失败:', error);
        showToast('查询失败，请重试');
    } finally {
        isIdentifyingBuilding = false;
        if (loadingEl) loadingEl.classList.remove('active');
        cancelHouseCodePickMode();
    }
}

/**
 * 取消房屋编码拾取模式
 */
function cancelHouseCodePickMode() {
    isHouseCodePickMode = false;
    const overlay = document.getElementById('map-pick-overlay');
    overlay.classList.remove('visible');
    overlay.querySelector('.map-pick-tip').textContent = '地图拾取模式：点击地图任意位置选择坐标，按 ESC 取消';
    document.getElementById('btn-house-code').classList.remove('active');
    if (AppState.map) {
        AppState.map.getTargetElement().style.cursor = '';
    }
}

/**
 * 复制文本到剪贴板（兼容方案）
 */
async function copyToClipboard(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
        return navigator.clipboard.writeText(text);
    }
    
    // 降级方案
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.style.position = 'fixed';
    textarea.style.left = '-9999px';
    textarea.style.top = '-9999px';
    document.body.appendChild(textarea);
    textarea.focus();
    textarea.select();
    
    try {
        const successful = document.execCommand('copy');
        document.body.removeChild(textarea);
        if (!successful) throw new Error('execCommand copy failed');
    } catch (error) {
        document.body.removeChild(textarea);
        throw error;
    }
}

// ESC 取消地图拾取或坐标复制模式
document.addEventListener('keydown', function(e) {
    if (e.key === 'Escape') {
        if (linkLedgerId) {
            cancelLedgerLink();
            showToast('已取消房屋关联');
            return;
        }
        if (document.getElementById('basement-form-modal').classList.contains('visible')) {
            closeBasementForm();
            showToast('已取消表单录入');
        } else if (isBasementPickMode) {
            cancelBasementPickMode();
            showToast('已取消地下室落图');
        } else if (isHouseCodePickMode) {
            cancelHouseCodePickMode();
            showToast('已取消房屋编码拾取');
        } else if (isCopyPickMode) {
            cancelCopyPickMode();
            showToast('已取消坐标复制');
        } else if (currentPickLedgerId) {
            cancelMapPick();
            openCoordMatchPanel();
            renderCoordMatchPanel();
            showToast('已取消地图拾取');
        }
    }
});

// 仅保存实际落图结果；企业认楼表单字段不持久化。
let linkLedgerId = null;
let pendingHouseLink = null;
let linkRequestVersion = 0;
let linkQueryBusy = false;

function cancelLedgerLink() {
    linkLedgerId = null;
    pendingHouseLink = null;
    linkRequestVersion++;
    linkQueryBusy = false;
    document.getElementById('house-claim-modal').classList.remove('visible');
    document.getElementById('map-pick-overlay').classList.remove('visible');
    if (AppState.map) AppState.map.getTargetElement().style.cursor = '';
    if (AppState.buildingHighlightSource) AppState.buildingHighlightSource.clear();
}

function startLinkLedger(id) {
    const ledger = AppState.ledgers.find(l => l.id === id);
    if (!ledger) return;
    cancelLedgerLink();
    if (isBasementPickMode) cancelBasementPickMode();
    if (isHouseCodePickMode) cancelHouseCodePickMode();
    if (isCopyPickMode) cancelCopyPickMode();
    if (currentPickLedgerId) cancelMapPick();
    linkLedgerId = id;
    AppState.selectedLedger = ledger;
    renderLedgerList();
    if (AppState.arcgisLayer) AppState.arcgisLayer.setVisible(true);
    syncBuildingLayerButton();
    const overlay = document.getElementById('map-pick-overlay');
    overlay.querySelector('.map-pick-tip').textContent = '关联房屋：点击要认领的楼栋，填写信息并确认；按 ESC 取消';
    overlay.classList.add('visible');
    AppState.map.getTargetElement().style.cursor = 'crosshair';
    showToast('请点击台账对应的楼栋');
}

async function pickLedgerBuilding(pixel) {
    if (linkQueryBusy) return;
    const id = linkLedgerId;
    const version = ++linkRequestVersion;
    const coords = ol.proj.toLonLat(AppState.map.getCoordinateFromPixel(pixel));
    linkQueryBusy = true;
    showMapLoading('正在拾取关联房屋...');
    try {
        const view = AppState.map.getView();
        const extent = ol.proj.transformExtent(view.calculateExtent(AppState.map.getSize()), 'EPSG:3857', 'EPSG:4326');
        const size = AppState.map.getSize();
        const params = new URLSearchParams({
            f: 'json', geometry: coords.join(','), geometryType: 'esriGeometryPoint',
            sr: '4326', layers: 'all', mapExtent: extent.join(','), tolerance: '0',
            imageDisplay: `${size[0]},${size[1]},96`, returnGeometry: 'true'
        });
        const response = await fetch(`https://fwaq.zjw.beijing.gov.cn/feature/arcgis/rest/services/sde_ywzt_build_2000/MapServer/identify?${params}`, { mode: 'cors' });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const data = await response.json();
        if (version !== linkRequestVersion || id !== linkLedgerId) return;
        if (data.error) throw new Error(data.error.message || '楼栋查询失败');
        const building = (data.results || []).find(r => String(r.attributes?.PFHOUSEID || '').trim());
        if (!building) {
            showToast('此处未拾取到有效房屋，请点击楼栋图斑');
            return;
        }
        const ledger = AppState.ledgers.find(l => l.id === id);
        if (!ledger) { cancelLedgerLink(); return; }
        if (building.geometry) {
            const geometry = new ol.format.EsriJSON().readGeometry(building.geometry, {
                dataProjection: 'EPSG:4326', featureProjection: 'EPSG:3857'
            });
            AppState.buildingHighlightSource.clear();
            AppState.buildingHighlightSource.addFeature(new ol.Feature({ geometry }));
        }
        pendingHouseLink = { id, code: String(building.attributes.PFHOUSEID).trim(), coords };
        const attrs = building.attributes;
        document.getElementById('house-claim-summary').textContent =
            `当前台账：${ledger.name || ledger.id}（${ledger.address || '-'}）\n选中楼栋：${attrs.LDNAME || '-'}\n房屋坐落：${attrs.ADRESS || '-'}\n房屋编码：${pendingHouseLink.code}`;
        document.getElementById('house-claim-form').reset();
        document.getElementById('map-pick-overlay').classList.remove('visible');
        AppState.map.getTargetElement().style.cursor = '';
        document.getElementById('house-claim-modal').classList.add('visible');
    } catch (error) {
        if (version === linkRequestVersion) showToast('房屋拾取失败，请重试');
        console.warn('[台账关联]', error);
    } finally {
        if (version === linkRequestVersion) linkQueryBusy = false;
        hideMapLoading();
    }
}

function confirmHouseClaim() {
    if (!pendingHouseLink || pendingHouseLink.id !== linkLedgerId) return;
    const ledger = AppState.ledgers.find(l => l.id === pendingHouseLink.id);
    if (!ledger) { cancelLedgerLink(); return; }
    ledger.fwbm = pendingHouseLink.code;
    [ledger.lon, ledger.lat] = pendingHouseLink.coords.map(v => Number(v.toFixed(6)));
    ledger.kjwz = `${ledger.lon},${ledger.lat}`;
    ledger.linked = true;
    cancelLedgerLink();
    renderLedgerList();
    showToast('关联成功，台账已上图');
}

function exportResults() {
    if (AppState.ledgers.length === 0) {
        showToast('暂无台账可导出');
        return;
    }
    
    // 优先使用导入时的原始表结构，只更新 fwbm 和 kjwz 两列
    const exportData = AppState.ledgers.map(l => {
        if (l.raw && typeof l.raw === 'object') {
            return {
                ...l.raw,
                fwbm: l.fwbm || '',
                kjwz: l.kjwz || ''
            };
        }
        //  fallback：无原始数据时使用通用结构
        return {
            '台账ID': l.id || '',
            '房屋名称': l.name || '',
            '房屋地址': l.address || '',
            'fwbm': l.fwbm || '',
            'kjwz': l.kjwz || ''
        };
    });
    
    const ws = XLSX.utils.json_to_sheet(exportData);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, '台账数据');
    
    const dateStr = new Date().toISOString().slice(0, 10);
    XLSX.writeFile(wb, `台账导出_${dateStr}.xlsx`);
    
    showToast('导出成功');
}

// ============================================
// UI 辅助函数
// ============================================

function showLoading(text) {
    document.getElementById('loading-text').textContent = text || '\u52a0\u8f7d\u4e2d...';
    document.getElementById('loading-overlay').classList.add('active');
}

function hideLoading() {
    document.getElementById('loading-overlay').classList.remove('active');
}

/**
 * \u663e\u793a\u5730\u56fe\u5c40\u90e8\u52a0\u8f7d\u63d0\u793a
 */
function showMapLoading(text) {
    const el = document.getElementById('map-loading');
    const txt = document.getElementById('map-loading-text');
    if (txt) txt.textContent = text || '\u67e5\u8be2\u4e2d...';
    if (el) el.classList.add('active');
}

/**
 * \u9690\u85cf\u5730\u56fe\u5c40\u90e8\u52a0\u8f7d\u63d0\u793a
 */
function hideMapLoading() {
    const el = document.getElementById('map-loading');
    if (el) el.classList.remove('active');
}

let toastTimer = null;
function showToast(message) {
    const toast = document.getElementById('toast');
    toast.textContent = message;
    toast.classList.add('active');
    
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
        toast.classList.remove('active');
    }, 2500);
}

// ============================================
// 新用户引导（按功能入口区分，危房监测以外
// 的入口引导后续补充）
// ============================================

const GUIDE_STEPS_BY_MODE = {
    // 危房监测房屋落图
    weifang: [
        {
            targetId: 'building-search-box',
            title: '&#128205; 第一步：定位到房屋附近',
            content: '先在地图上漫游找到您管理的区域，或者直接在左上角搜索框输入小区、街道或地址名称，快速定位到房屋附近。'
        },
        {
            targetId: 'btn-house-code',
            title: '&#127991; 第二步：拾取房屋编码',
            content: '地图放大到能看清具体房屋后，点击右下角 <strong>拾取房屋编码</strong> 按钮，再在楼栋图斑上点击，系统会自动复制房屋编码。'
        },
        {
            targetId: null,
            title: '&#128203; 第三步：粘贴到金山文档',
            content: '复制成功后，切换到金山文档，将编码粘贴到房屋编码列即可完成录入。'
        }
    ],
    // 普通房屋落图 / 片区落点：引导后续补充
    normal: null,
    pian: null,
    // 备案地下室落图
    basement: [
        {
            targetId: 'building-search-box',
            title: '&#128205; 第一步：定位到目标楼栋',
            content: '先在地图上漫游找到目标区域，或在左上角搜索框输入小区、街道或地址名称，快速定位到要备案的楼栋附近。'
        },
        {
            targetId: 'btn-basement-record',
            title: '&#128204; 第二步：开始落图',
            content: '点击顶部菜单 <strong>备案地下室落图</strong> - <strong>落图</strong>，然后在楼栋图斑上点击，系统会自动回填房屋编码、楼栋名称和坐落；历史导出的 Excel 文件可选择 <strong>导入文件</strong> 批量上传到服务器。'
        },
        {
            targetId: null,
            title: '&#128221; 第三步：填写备案表单',
            content: '带 <strong style="color:#e74c3c">*</strong> 的为必填项；坐落地址务必与不动产权证书或门楼牌号证明信一致；选择附件后会自动上传，请留意上传结果提示。'
        },
        {
            targetId: null,
            title: '&#128190; 第四步：保存',
            content: '保存后记录会<strong>实时存储到服务器</strong>（按登录账号区分归属）。'
        }
    ]
};

let currentGuideStep = 0;
let currentGuideMode = null;
let activeGuideSteps = [];

/**
 * 显示指定功能入口的新用户引导
 */
function showGuideForMode(mode) {
    const steps = GUIDE_STEPS_BY_MODE[mode];
    if (!steps || steps.length === 0) return;  // 该入口暂无引导
    if (localStorage.getItem(`guideDismissed_${mode}`) === '1') return;

    currentGuideMode = mode;
    activeGuideSteps = steps;
    currentGuideStep = 0;
    renderGuideStep();

    const overlay = document.getElementById('guide-overlay');
    if (overlay) {
        overlay.classList.add('visible');
        overlay.onclick = function(e) {
            if (e.target === overlay) dismissGuide();
        };
    }
}

/**
 * 渲染当前引导步骤
 */
function renderGuideStep() {
    const step = activeGuideSteps[currentGuideStep];
    const badge = document.getElementById('guide-step-badge');
    const title = document.getElementById('guide-title');
    const body = document.getElementById('guide-body');
    const spotlight = document.getElementById('guide-spotlight');
    const prevBtn = document.getElementById('guide-prev-btn');
    const nextBtn = document.getElementById('guide-next-btn');
    const card = document.getElementById('guide-card');

    if (!step) return;
    if (badge) badge.textContent = `步骤 ${currentGuideStep + 1} / ${activeGuideSteps.length}`;
    if (title) title.innerHTML = step.title;
    if (body) body.innerHTML = step.content;
    if (prevBtn) prevBtn.style.visibility = currentGuideStep > 0 ? 'visible' : 'hidden';
    if (nextBtn) nextBtn.textContent = currentGuideStep === activeGuideSteps.length - 1 ? '开始操作' : '下一步';
    
    if (step.targetId) {
        const target = document.getElementById(step.targetId);
        if (target && spotlight) {
            const rect = target.getBoundingClientRect();
            const padding = 12;
            const size = Math.max(rect.width, rect.height) + padding * 2;
            spotlight.style.display = 'block';
            spotlight.style.width = `${size}px`;
            spotlight.style.height = `${size}px`;
            spotlight.style.left = `${rect.left + rect.width / 2 - size / 2}px`;
            spotlight.style.top = `${rect.top + rect.height / 2 - size / 2}px`;
            spotlight.style.borderRadius = step.targetId === 'building-search-box' ? '12px' : '50%';
        }
    } else if (spotlight) {
        spotlight.style.display = 'none';
    }
}

/**
 * 下一步
 */
function nextGuideStep() {
    if (currentGuideStep < activeGuideSteps.length - 1) {
        currentGuideStep++;
        renderGuideStep();
    } else {
        dismissGuide();
    }
}

/**
 * 上一步
 */
function prevGuideStep() {
    if (currentGuideStep > 0) {
        currentGuideStep--;
        renderGuideStep();
    }
}

/**
 * 关闭引导
 */
function dismissGuide() {
    const overlay = document.getElementById('guide-overlay');
    if (overlay) overlay.classList.remove('visible');

    const noMore = document.getElementById('guide-no-more');
    if (noMore && noMore.checked && currentGuideMode) {
        localStorage.setItem(`guideDismissed_${currentGuideMode}`, '1');
    }
}

// ============================================
// 登录认证
// ============================================

let loginCaptchaCode = '';

/**
 * 判断当前登录用户是否为 admin
 */
function isAdminUser() {
    return (sessionStorage.getItem('loginUsername') || '').trim().toLowerCase() === 'admin';
}

/**
 * 显示功能入口选择弹窗
 */
function showModeModal() {
    const overlay = document.getElementById('mode-overlay');
    if (overlay) overlay.classList.add('visible');
}

/**
 * 选择功能入口：记录选择并展示对应引导
 */
function selectAppMode(mode) {
    if (linkLedgerId) cancelLedgerLink();
    sessionStorage.setItem('appMode', mode);
    const overlay = document.getElementById('mode-overlay');
    if (overlay) overlay.classList.remove('visible');
    showGuideForMode(mode);
}

/**
 * 初始化应用（登录成功后调用）
 */
function initApp() {
    initMap();
    loadDemoData();
    setupMapEvents();

    // admin：不弹功能入口选择，也不显示任何软件引导
    if (isAdminUser()) return;

    // 同一会话内已选过入口则直接进入，并展示对应引导
    const mode = sessionStorage.getItem('appMode');
    if (mode) {
        showGuideForMode(mode);
    } else {
        showModeModal();
    }
}

/**
 * 初始化登录状态
 */
function initLogin() {
    const username = sessionStorage.getItem('loginUsername') || 'guest';
    const userEl = document.getElementById('current-username');
    if (userEl) userEl.textContent = username;

    if (sessionStorage.getItem('loginVerified') === '1') {
        hideLoginOverlay();
        initApp();
        return;
    }
    showLoginOverlay();
    refreshLoginCaptcha();
}

/**
 * 显示登录弹窗
 */
function showLoginOverlay() {
    const overlay = document.getElementById('login-overlay');
    if (overlay) overlay.classList.remove('hidden');
}

/**
 * 隐藏登录弹窗
 */
function hideLoginOverlay() {
    const overlay = document.getElementById('login-overlay');
    if (overlay) overlay.classList.add('hidden');
}

/**
 * 生成验证码
 */
function generateCaptcha() {
    const chars = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
    let code = '';
    for (let i = 0; i < 4; i++) {
        code += chars[Math.floor(Math.random() * chars.length)];
    }
    return code;
}

/**
 * 刷新登录验证码
 */
function refreshLoginCaptcha() {
    loginCaptchaCode = generateCaptcha();
    const canvas = document.getElementById('login-captcha-canvas');
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    const width = canvas.width;
    const height = canvas.height;
    
    // 背景
    ctx.fillStyle = '#f8f8f8';
    ctx.fillRect(0, 0, width, height);
    
    // 干扰线
    for (let i = 0; i < 6; i++) {
        ctx.strokeStyle = `rgba(${Math.floor(Math.random() * 200)},${Math.floor(Math.random() * 200)},${Math.floor(Math.random() * 200)},0.3)`;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(Math.random() * width, Math.random() * height);
        ctx.lineTo(Math.random() * width, Math.random() * height);
        ctx.stroke();
    }
    
    // 字符
    const fontSize = 26;
    ctx.font = `bold ${fontSize}px sans-serif`;
    ctx.textBaseline = 'middle';
    const charWidth = width / loginCaptchaCode.length;
    for (let i = 0; i < loginCaptchaCode.length; i++) {
        ctx.save();
        ctx.translate(charWidth * i + charWidth / 2, height / 2);
        ctx.rotate((Math.random() - 0.5) * 0.4);
        ctx.fillStyle = `rgb(${Math.floor(Math.random() * 100 + 20)},${Math.floor(Math.random() * 100 + 20)},${Math.floor(Math.random() * 100 + 20)})`;
        ctx.fillText(loginCaptchaCode[i], -fontSize / 3, 0);
        ctx.restore();
    }
    
    document.getElementById('login-captcha').value = '';
}

/**
 * 根据用户名派生密码
 * 规则：用户名 MD5 后取前 8 位（小写）
 */
function derivePasswordFromUsername(username) {
    const s = username.trim();
    if (!s) return '';
    return CryptoJS.MD5(s).toString().slice(0, 8);
}

/**
 * 处理登录提交
 */
function handleLogin() {
    const username = document.getElementById('login-username').value || '';
    const password = document.getElementById('login-password').value || '';
    const captcha = document.getElementById('login-captcha').value || '';
    const errorEl = document.getElementById('login-error');
    
    if (!username.trim()) {
        errorEl.textContent = '请输入用户名';
        return;
    }
    if (!password) {
        errorEl.textContent = '请输入密码';
        return;
    }
    if (!captcha.trim()) {
        errorEl.textContent = '请输入验证码';
        return;
    }
    if (captcha.trim().toLowerCase() !== loginCaptchaCode.toLowerCase()) {
        errorEl.textContent = '验证码错误';
        refreshLoginCaptcha();
        return;
    }
    
    const expectedPassword = derivePasswordFromUsername(username);
    if (password !== expectedPassword) {
        errorEl.textContent = '用户名或密码错误';
        document.getElementById('login-password').value = '';
        refreshLoginCaptcha();
        return;
    }
    
    sessionStorage.setItem('loginVerified', '1');
    sessionStorage.setItem('loginUsername', username.trim());
    const userEl = document.getElementById('current-username');
    if (userEl) userEl.textContent = username.trim();
    errorEl.textContent = '';
    hideLoginOverlay();
    // 登录点击属于用户手势，在此解锁音频，后续匹配完成提示音才能播放
    unlockMatchAudio();
    initApp();
    showToast('登录成功');
}

/**
 * 退出登录
 */
function logout() {
    if (linkLedgerId) cancelLedgerLink();
    sessionStorage.removeItem('loginVerified');
    sessionStorage.removeItem('loginUsername');
    sessionStorage.removeItem('appMode');
    location.reload();
}

// 登录框回车提交
['login-username', 'login-password', 'login-captcha'].forEach(id => {
    const el = document.getElementById(id);
    if (el) {
        el.addEventListener('keydown', function(e) {
            if (e.key === 'Enter') handleLogin();
        });
    }
});


// ============================================
// 片区落点（天地图兴趣点 → kjwz 经纬度）
// ============================================

const PianState = {
    ledgers: [],
    searchKeyword: '',
    currentTab: 'all'  // all / located / unlocated
};

const PIAN_PAGE_SIZE = 200;
let pianMatchResults = [];
let pianMatchRunning = false;
let pianMatchAborted = false;
let pianCurrentPage = 1;
let pianLastListRenderAt = 0;
const pianExpandedDetails = new Set();

/**
 * 判断台账是否已落点（kjwz 有值且解析出坐标）
 */
function isPianLocated(ledger) {
    return !!ledger.kjwz && ledger.lon !== null && ledger.lat !== null;
}

/**
 * 显示片区落点面板（与房屋台账面板互斥）
 */
function showPianPanel() {
    const ledgerPanel = document.getElementById('ledger-panel');
    if (ledgerPanel) ledgerPanel.classList.add('hidden-panel');
    const panel = document.getElementById('pian-panel');
    const toggle = document.getElementById('pian-panel-toggle');
    if (panel) {
        panel.classList.remove('hidden-panel');
        panel.classList.remove('collapsed');
    }
    if (toggle) toggle.innerHTML = '&#9664;';
}

/**
 * 折叠/展开片区落点面板
 */
function togglePianPanel() {
    const panel = document.getElementById('pian-panel');
    const toggle = document.getElementById('pian-panel-toggle');
    panel.classList.toggle('collapsed');
    toggle.innerHTML = panel.classList.contains('collapsed') ? '&#9654;' : '&#9664;';
}

function switchPianTab(tab) {
    PianState.currentTab = tab;
    document.querySelectorAll('#pian-panel .panel-tab').forEach(t => {
        t.classList.toggle('active', t.dataset.tab === tab);
    });
    renderPianLedgerList();
}

function handlePianSearch(keyword) {
    PianState.searchKeyword = keyword;
    renderPianLedgerList();
}

/**
 * 渲染片区台账列表
 */
function renderPianLedgerList() {
    const listEl = document.getElementById('pian-ledger-list');
    const countEl = document.getElementById('pian-ledger-count');
    if (!listEl) return;

    let filtered = PianState.ledgers;
    if (PianState.currentTab === 'located') {
        filtered = filtered.filter(isPianLocated);
    } else if (PianState.currentTab === 'unlocated') {
        filtered = filtered.filter(l => !isPianLocated(l));
    }

    if (PianState.searchKeyword) {
        const kw = PianState.searchKeyword.toLowerCase();
        filtered = filtered.filter(l =>
            (l.name || '').toLowerCase().includes(kw) ||
            (l.id || '').toLowerCase().includes(kw) ||
            (l.address || '').toLowerCase().includes(kw)
        );
    }

    countEl.textContent = `共 ${filtered.length} 条`;

    if (filtered.length === 0) {
        listEl.innerHTML = '<div style="text-align:center;padding:40px 20px;color:#999;font-size:13px;">暂无片区台账数据</div>';
        return;
    }

    listEl.innerHTML = filtered.map(ledger => {
        const located = isPianLocated(ledger);
        const tagClass = located ? '' : 'unlinked';
        const tagText = located ? '已落点' : '未落点';
        const subInfo = located
            ? `<span>坐标: ${ledger.lon.toFixed(5)}, ${ledger.lat.toFixed(5)}</span>`
            : '';
        const clickAttr = located
            ? `onclick="flyToCoord(${ledger.lon}, ${ledger.lat})" style="cursor:pointer;" title="点击定位到地图"`
            : '';

        return `
            <div class="ledger-item" data-id="${ledger.id}" ${clickAttr}>
                <div class="ledger-item-header">
                    <div class="ledger-item-name">${ledger.name || '未命名台账'}</div>
                    <div class="ledger-item-tag ${tagClass}">${tagText}</div>
                </div>
                <div class="ledger-item-info">
                    <span>&#128205; ${ledger.address || '-'}</span>
                    ${subInfo}
                </div>
            </div>
        `;
    }).join('');
}

// ============================================
// 片区落点 - 自动匹配（天地图兴趣点 + 行政区校验）
// ============================================

/**
 * 启动片区落点自动匹配
 */
function startPianAutoMatch() {
    if (PianState.ledgers.length === 0) {
        showToast('请先通过【片区落点 → 导入台账】导入数据');
        return;
    }

    const targets = PianState.ledgers.filter(l => !isPianLocated(l));
    if (targets.length === 0) {
        showToast('所有台账已落点');
        return;
    }

    if (!confirm(`将对 ${targets.length} 条未落点台账进行天地图兴趣点匹配，是否继续？`)) {
        return;
    }

    pianMatchResults = targets.map(l => ({
        id: l.id,
        address: l.address || '',
        matched: false,
        kjwz: '',
        lon: null,
        lat: null,
        poiName: '',
        trace: [],
        adopted: false,
    }));
    pianCurrentPage = 1;
    pianMatchAborted = false;
    pianLastListRenderAt = 0;
    pianExpandedDetails.clear();

    openPianMatchModal();
    updatePianMatchView(true);

    runPianMatch(targets).catch(err => {
        console.error('[片区落点] 匹配执行失败:', err);
        pianMatchRunning = false;
        updatePianMatchView(true);
        document.getElementById('pian-close-btn').disabled = false;
    });
}

/**
 * 逐条执行兴趣点匹配
 */
async function runPianMatch(targets) {
    pianMatchRunning = true;

    let processed = 0;
    for (const target of targets) {
        if (pianMatchAborted) break;
        // 每次渲染可能重排 pianMatchResults，按 id 取当前结果对象
        const result = pianMatchResults.find(r => r.id === target.id);
        const ledger = PianState.ledgers.find(l => l.id === target.id);

        if (result && ledger) {
            try {
                const { hit, trace, madeRequest } = await searchPoiForLedger(ledger);
                result.trace = trace;
                if (hit) {
                    result.matched = true;
                    result.kjwz = hit.kjwz;
                    result.lon = hit.lon;
                    result.lat = hit.lat;
                    result.poiName = hit.poiName;
                }
                // 真实发请求后间隔一下，避免触发天地图限流；缓存命中只做微小让渡
                await sleep(madeRequest ? 150 : 10);
            } catch (err) {
                console.warn(`[片区落点] ${result.address} 匹配失败:`, err);
                result.trace = [`匹配异常：${err.message}`];
            }
        }

        processed++;
        updatePianMatchView(false, processed, targets.length);
    }

    pianMatchRunning = false;
    document.getElementById('pian-close-btn').disabled = false;
    updatePianMatchView(true, processed, targets.length);
    const matched = pianMatchResults.filter(r => r.matched).length;
    if (pianMatchAborted) {
        showToast(`片区落点匹配已取消，已匹配 ${matched} 条，请采纳结果`);
    } else {
        showToast(`片区落点匹配完成：已匹配 ${matched} 条，未匹配 ${pianMatchResults.length - matched} 条，请采纳结果`);
    }
}

/**
 * 天地图搜索单条台账的兴趣点（带行政区校验）
 * 返回 { hit, trace, madeRequest }：hit 为 { kjwz, lon, lat, poiName } 或 null
 */
async function searchPoiForLedger(ledger) {
    const trace = [];
    let madeRequest = false;
    const queries = buildAddressQueries(ledger.address || '');
    if (queries.length === 0) {
        trace.push('地址为空，未生成有效搜索词');
        return { hit: null, trace, madeRequest };
    }

    const regionDesc = [ledger.regionA, ledger.regionB].filter(v => v && String(v).trim()).join(' / ');

    for (let i = 0; i < queries.length; i++) {
        const q = queries[i];
        const fromCache = tiandituSearchCache.has(q);
        let candidates = [];
        try {
            if (!fromCache) madeRequest = true;
            candidates = await searchTiandituCoordCached(q);
        } catch (err) {
            trace.push(`搜索词「${q}」：天地图请求失败（${err.message}）`);
            continue;
        }
        if (candidates.length === 0) {
            trace.push(`搜索词「${q}」：天地图无候选点${fromCache ? '（缓存）' : ''}`);
        } else {
            trace.push(`搜索词「${q}」：${candidates.length} 个候选点${fromCache ? '（缓存）' : ''}`);
        }

        for (const c of candidates) {
            if (pianMatchAborted) return { hit: null, trace, madeRequest };
            const label = `候选「${c.name || '未知'}」(${c.lon.toFixed(5)}, ${c.lat.toFixed(5)})`;

            // 行政区校验：指定了 A/B 字段时，兴趣点名称/地址须命中其一，防止点偏离太远
            if (!poiMatchesRegion(ledger, c)) {
                trace.push(`${label} → 行政区校验不通过（兴趣点地址：${c.address || '-'}，要求：${regionDesc}）`);
                continue;
            }

            const lon = parseFloat(c.lon.toFixed(5));
            const lat = parseFloat(c.lat.toFixed(5));
            trace.push(`${label} → ✓ 通过校验，坐标 ${lon},${lat}`);
            return {
                hit: { kjwz: `${lon},${lat}`, lon, lat, poiName: c.name || '' },
                trace,
                madeRequest
            };
        }
        if (i < queries.length - 1) await sleep(150);
    }
    trace.push('所有搜索词与候选点均未通过，保持未落点');
    return { hit: null, trace, madeRequest };
}

/**
 * 校验兴趣点是否落在台账指定的行政区（A/B 字段）内
 * 未指定 A/B 字段时不做校验，直接通过
 */
function poiMatchesRegion(ledger, candidate) {
    const regions = [ledger.regionA, ledger.regionB]
        .map(v => String(v || '').trim())
        .filter(v => v.length > 0);
    if (regions.length === 0) return true;

    const haystack = `${candidate.name || ''} ${candidate.address || ''}`;
    return regions.some(v => {
        if (haystack.includes(v)) return true;
        const norm = normalizeRegionName(v);
        return norm.length >= 2 && haystack.includes(norm);
    });
}

/**
 * 更新片区匹配弹窗（进度 + 列表）
 */
function updatePianMatchView(forceListRender = false, processed = null, total = null) {
    const totalCount = total !== null ? total : pianMatchResults.length;
    const processedCount = processed !== null ? processed : pianMatchResults.length;
    const matchedCount = pianMatchResults.filter(r => r.matched).length;
    const unmatchedCount = pianMatchResults.length - matchedCount;
    const progress = totalCount > 0 ? Math.round(processedCount / totalCount * 100) : 0;

    document.getElementById('pian-progress-fill').style.width = `${progress}%`;
    const runningText = pianMatchRunning
        ? `<span style="color:#f39c12;">匹配中: ${processedCount} / ${totalCount}</span>`
        : '';
    document.getElementById('pian-stats').innerHTML = `
        <span>总台账: ${totalCount}</span>
        <span>已处理: ${processedCount}</span>
        <span>已匹配: ${matchedCount}</span>
        <span>未匹配: ${unmatchedCount}</span>
        ${runningText}
    `;

    // 排序：已匹配在前，未匹配在后（保持稳定顺序）
    pianMatchResults.sort((a, b) => (b.matched ? 1 : 0) - (a.matched ? 1 : 0));

    // 与房屋落图一致：匹配期间列表渲染节流 + 选区保护 + 最小化时跳过重绘
    const listEl = document.getElementById('pian-result-list');
    const modalMinimized = document.getElementById('pian-match-modal').classList.contains('minimized');
    const renderDue = Date.now() - pianLastListRenderAt >= 1500;
    const shouldRenderList = !modalMinimized
        && (forceListRender || !pianMatchRunning || (renderDue && !hasSelectionIn(listEl)));

    if (shouldRenderList) {
        pianLastListRenderAt = Date.now();
        if (pianMatchResults.length === 0) {
            listEl.innerHTML = '<div style="text-align:center;padding:20px;color:#999;font-size:13px;">等待匹配结果...</div>';
        } else {
            const pageResults = getPianPageResults();
            listEl.innerHTML = pageResults.map(r => {
                const hasTrace = r.trace && r.trace.length > 0;
                const expanded = pianExpandedDetails.has(r.id) ? 'visible' : '';
                const traceHtml = hasTrace ? `
                        <div class="match-details ${expanded}" id="pian-details-${r.id}">
                            <div class="match-details-title">匹配过程（点击收起）</div>
                            <div class="match-trace">${r.trace.map(escapeHtml).join('<br>')}</div>
                        </div>` : '';

                if (!r.matched) {
                    return `
                        <div class="match-result-item">
                            <div class="match-result-status unmatched"></div>
                            <div class="match-result-main" ${hasTrace ? `onclick="togglePianDetails('${r.id}')" style="cursor:pointer;"` : ''}>
                                <div class="match-result-address">${r.address || '-'}</div>
                                <div class="match-result-detail">未匹配${hasTrace ? '（点击查看匹配过程）' : ''}</div>
                                ${traceHtml}
                            </div>
                        </div>
                    `;
                }

                return `
                    <div class="match-result-item">
                        <div class="match-result-status matched"></div>
                        <div class="match-result-main" onclick="togglePianDetails('${r.id}')">
                            <div class="match-result-address">${r.address || '-'}</div>
                            <div class="match-result-detail">
                                落点坐标: ${r.kjwz || '-'}${r.poiName ? ` | 兴趣点: ${r.poiName}` : ''}
                            </div>
                            ${traceHtml}
                        </div>
                        <div class="match-result-actions">
                            <button class="coord-locate-btn" onclick="event.stopPropagation(); flyToCoord(${r.lon}, ${r.lat})" title="定位到地图">&#128205;</button>
                            <button class="match-adopt-btn ${r.adopted ? 'adopted' : ''}"
                                    onclick="event.stopPropagation(); adoptPianResult('${r.id}')"
                                    ${r.adopted ? 'disabled' : ''}>
                                ${r.adopted ? '已采纳' : '采纳'}
                            </button>
                        </div>
                    </div>
                `;
            }).join('');
        }
    }

    // 更新本页采纳按钮状态
    const hasAdoptable = getPianPageResults().some(r => r.matched && !r.adopted);
    document.getElementById('pian-adopt-all-btn').disabled = !hasAdoptable || pianMatchRunning;

    renderPianPagination();
}

/**
 * 渲染片区匹配分页
 */
function renderPianPagination() {
    const total = pianMatchResults.length;
    const totalPages = Math.max(1, Math.ceil(total / PIAN_PAGE_SIZE));
    const paginationEl = document.getElementById('pian-pagination');
    if (!paginationEl) return;

    if (total <= PIAN_PAGE_SIZE) {
        paginationEl.innerHTML = '';
        return;
    }

    paginationEl.innerHTML = `
        <button onclick="changePianPage(-1)" ${pianCurrentPage <= 1 ? 'disabled' : ''}>上一页</button>
        <span>第 ${pianCurrentPage}/${totalPages} 页，共 ${total} 条</span>
        <button onclick="changePianPage(1)" ${pianCurrentPage >= totalPages ? 'disabled' : ''}>下一页</button>
    `;
}

function changePianPage(delta) {
    const totalPages = Math.max(1, Math.ceil(pianMatchResults.length / PIAN_PAGE_SIZE));
    const newPage = pianCurrentPage + delta;
    if (newPage < 1 || newPage > totalPages) return;
    pianCurrentPage = newPage;
    updatePianMatchView(true);
}

function getPianPageResults() {
    const start = (pianCurrentPage - 1) * PIAN_PAGE_SIZE;
    const end = Math.min(start + PIAN_PAGE_SIZE, pianMatchResults.length);
    return pianMatchResults.slice(start, end);
}

/**
 * 展开/收起片区匹配过程详情（记录展开状态，刷新后保持）
 */
function togglePianDetails(id) {
    const el = document.getElementById(`pian-details-${id}`);
    if (!el) return;
    el.classList.toggle('visible');
    if (el.classList.contains('visible')) {
        pianExpandedDetails.add(id);
    } else {
        pianExpandedDetails.delete(id);
    }
}

/**
 * 采纳单条匹配结果：写入台账 kjwz 列
 */
function adoptPianResult(id) {
    const result = pianMatchResults.find(r => r.id === id);
    if (!result || !result.matched || result.adopted) return;

    const ledger = PianState.ledgers.find(l => l.id === id);
    if (!ledger) return;

    ledger.kjwz = result.kjwz;
    ledger.lon = result.lon;
    ledger.lat = result.lat;
    result.adopted = true;

    renderPianLedgerList();
    updatePianMatchView(true);
    showToast(`已采纳落点坐标：${result.kjwz}`);
}

/**
 * 批量采纳当前页已匹配结果
 */
function adoptAllPianResults() {
    const pageResults = getPianPageResults();
    let count = 0;
    pageResults.forEach(r => {
        if (!r.matched || r.adopted) return;
        const ledger = PianState.ledgers.find(l => l.id === r.id);
        if (!ledger) return;
        ledger.kjwz = r.kjwz;
        ledger.lon = r.lon;
        ledger.lat = r.lat;
        r.adopted = true;
        count++;
    });

    if (count > 0) {
        renderPianLedgerList();
        updatePianMatchView(true);
        showToast(`本页采纳 ${count} 条落点坐标`);
    }
}

function openPianMatchModal() {
    const modal = document.getElementById('pian-match-modal');
    modal.classList.add('visible');
    modal.classList.remove('minimized');
    const minBtn = document.getElementById('pian-min-btn');
    if (minBtn) {
        minBtn.textContent = '—';
        minBtn.title = '最小化';
    }
    // 关闭按钮保持可用：匹配进行中关闭弹窗即中止匹配
    document.getElementById('pian-close-btn').disabled = false;
    document.getElementById('pian-adopt-all-btn').disabled = true;
}

function closePianMatchModal() {
    document.getElementById('pian-match-modal').classList.remove('visible');
    if (pianMatchRunning) pianMatchAborted = true;
}

/**
 * 最小化/还原片区匹配弹窗（最小化后可继续操作地图）
 */
function togglePianModalMinimize() {
    const modal = document.getElementById('pian-match-modal');
    const btn = document.getElementById('pian-min-btn');
    modal.classList.toggle('minimized');
    const minimized = modal.classList.contains('minimized');
    btn.textContent = minimized ? '▢' : '—';
    btn.title = minimized ? '还原' : '最小化';
    if (!minimized) updatePianMatchView(true);
}

/**
 * 导出片区落点结果
 */
function exportPianResults() {
    if (PianState.ledgers.length === 0) {
        showToast('暂无片区台账可导出');
        return;
    }

    // 优先使用导入时的原始表结构，只更新 kjwz 列
    const exportData = PianState.ledgers.map(l => {
        if (l.raw && typeof l.raw === 'object') {
            return {
                ...l.raw,
                kjwz: l.kjwz || ''
            };
        }
        return {
            '台账ID': l.id || '',
            '名称': l.name || '',
            '地址': l.address || '',
            'kjwz': l.kjwz || ''
        };
    });

    const ws = XLSX.utils.json_to_sheet(exportData);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, '片区落点');

    const dateStr = new Date().toISOString().slice(0, 10);
    XLSX.writeFile(wb, `片区落点导出_${dateStr}.xlsx`);

    showToast('导出成功');
}
