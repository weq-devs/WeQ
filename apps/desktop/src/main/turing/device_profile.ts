/**
 * TDID risk 请求（`/jprx/1941`）的 `deviceObj` 模板。
 *
 * 这是从 pd.qq.com 的 TDID SDK 实际生成的一次真实 Linux / Chrome 样本里抓下来的
 * 设备指纹快照（字段编号含义由 SDK 内部决定，这里只负责原样回放；共 87 个静态字段）。
 * SDK 的 `getRisk3058693fV3` 每次用两个动态位覆盖：
 * - `1`  持久设备 UUID（**必须来自账号配置**，见 `AccountConfig.turing.deviceUuid`）；
 * - `2`  DFP ticket —— 实测**是空串**，SDK 里不会额外请求 DFP 接口。
 *
 * 与真实环境差太远时风险服务会直接拒绝（`ret` 非 0），换平台/换浏览器要重新抓样本。
 */

/** `deviceObj` 里由调用方覆盖的动态字段编号。 */
export const DEVICE_UUID_KEY = '1';
/** DFP ticket：实测为空串，保留常量只为对齐 SDK 的字段语义。 */
export const DFP_TICKET_KEY = '2';
/** 映射平台票据（`EH()` 读 `p95886f3f` 后半段），没有时为空串。 */
export const MAPPING_TICKET_KEY = '4004';

/**
 * 静态指纹部分（不含 `1` / `2` / `4004`）。数值键在 JS 对象里按升序枚举，
 * 与 SDK 计算 `statisticsInfo[10]` 时 `Object.keys` 的顺序一致。
 */
export const DEVICE_PROFILE: Readonly<Record<string, string>> = {
  '3': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36',
  '4': 'Linux x86_64',
  '5': 'true',
  '6': '-480',
  '7': '3849105057',
  '8': 'PDF Viewer, Chrome PDF Viewer, Chromium PDF Viewer, Microsoft Edge PDF Viewer, WebKit built-in PDF',
  '9': 'Arial, Bauhaus 93, Courier New, Times New Roman',
  '10': '1280x720',
  '11': 'audio/aac,audio/flac,audio/mpeg,audio/mp4; codecs="mp4a.40.2",audio/ogg; codecs="flac",audio/ogg; codecs="vorbis",audio/ogg; codecs="opus",audio/wav; codecs="1",audio/webm; codecs="vorbis",audio/webm; codecs="opus",audio/x-mpegurl',
  '12': 'video/mp4; codecs="flac",video/ogg; codecs="opus",video/webm; codecs="vp9, opus",video/webm; codecs="vp8, vorbis"',
  '13': 'Google Inc. (AMD)',
  '14': 'ANGLE (AMD, AMD Radeon Graphics (radeonsi renoir ACO), OpenGL 4.6)',
  '15': '{"extensions":"[\\"ANGLE_instanced_arrays\\",\\"EXT_blend_minmax\\",\\"EXT_clip_control\\",\\"EXT_color_buffer_half_float\\",\\"EXT_depth_clamp\\",\\"EXT_disjoint_timer_query\\",\\"EXT_float_blend\\",\\"EXT_frag_depth\\",\\"EXT_polygon_offset_clamp\\",\\"EXT_shader_texture_lod\\",\\"EXT_texture_compression_bptc\\",\\"EXT_texture_compression_rgtc\\",\\"EXT_texture_filter_anisotropic\\",\\"EXT_texture_mirror_clamp_to_edge\\",\\"EXT_sRGB\\",\\"KHR_parallel_shader_compile\\",\\"OES_element_index_uint\\",\\"OES_fbo_render_mipmap\\",\\"OES_standard_derivatives\\",\\"OES_texture_float\\",\\"OES_texture_float_linear\\",\\"OES_texture_half_float\\",\\"OES_texture_half_float_linear\\",\\"OES_vertex_array_object\\",\\"WEBGL_blend_func_extended\\",\\"WEBGL_color_buffer_float\\",\\"WEBGL_compressed_texture_s3tc\\",\\"WEBGL_compressed_texture_s3tc_srgb\\",\\"WEBGL_debug_renderer_info\\",\\"WEBGL_debug_shaders\\",\\"WEBGL_depth_texture\\",\\"WEBGL_draw_buffers\\",\\"WEBGL_lose_context\\",\\"WEBGL_multi_draw\\",\\"WEBGL_polygon_mode\\"]","general":{"MAX_ANISOTROPY":16,"ANTIALIAS":"yes","ALIASED_LINE_WIDTH_RANGE":"[1, 2048]","ALIASED_POINT_SIZE_RANGE":"[1, 2048]","MAX_VIEWPORT_DIMS":"[16384, 16384]","ALPHA_BITS":8,"BLUE_BITS":8,"DEPTH_BITS":24,"GREEN_BITS":8,"MAX_COMBINED_TEXTURE_IMAGE_UNITS":64,"MAX_CUBE_MAP_TEXTURE_SIZE":16384,"MAX_FRAGMENT_UNIFORM_VECTORS":1024,"MAX_RENDERBUFFER_SIZE":16384,"MAX_TEXTURE_IMAGE_UNITS":32,"MAX_TEXTURE_SIZE":16384,"MAX_VARYING_VECTORS":32,"MAX_VERTEX_ATTRIBS":16,"MAX_VERTEX_TEXTURE_IMAGE_UNITS":32,"MAX_VERTEX_UNIFORM_VECTORS":1024,"RED_BITS":8,"RENDERER":"WebKit WebGL","SHADING_LANGUAGE_VERSION":"WebGL GLSL ES 1.0 (OpenGL ES GLSL ES 1.0 Chromium)","STENCIL_BITS":0,"VENDOR":"WebKit","VERSION":"WebGL 1.0 (OpenGL ES 2.0 Chromium)"},"shaderPrecision":{"VERTEX_SHADER HIGH_FLOAT precision":23,"VERTEX_SHADER HIGH_FLOAT rangeMin":127,"VERTEX_SHADER HIGH_FLOAT rangeMax":127,"VERTEX_SHADER MEDIUM_FLOAT precision":10,"VERTEX_SHADER MEDIUM_FLOAT rangeMin":15,"VERTEX_SHADER MEDIUM_FLOAT rangeMax":15,"VERTEX_SHADER LOW_FLOAT precision":10,"VERTEX_SHADER LOW_FLOAT rangeMin":15,"VERTEX_SHADER LOW_FLOAT rangeMax":15,"VERTEX_SHADER HIGH_INT precision":0,"VERTEX_SHADER HIGH_INT rangeMin":31,"VERTEX_SHADER HIGH_INT rangeMax":30,"VERTEX_SHADER MEDIUM_INT precision":0,"VERTEX_SHADER MEDIUM_INT rangeMin":15,"VERTEX_SHADER MEDIUM_INT rangeMax":14,"VERTEX_SHADER LOW_INT precision":0,"VERTEX_SHADER LOW_INT rangeMin":15,"VERTEX_SHADER LOW_INT rangeMax":14,"FRAGMENT_SHADER HIGH_FLOAT precision":23,"FRAGMENT_SHADER HIGH_FLOAT rangeMin":127,"FRAGMENT_SHADER HIGH_FLOAT rangeMax":127,"FRAGMENT_SHADER MEDIUM_FLOAT precision":10,"FRAGMENT_SHADER MEDIUM_FLOAT rangeMin":15,"FRAGMENT_SHADER MEDIUM_FLOAT rangeMax":15,"FRAGMENT_SHADER LOW_FLOAT precision":10,"FRAGMENT_SHADER LOW_FLOAT rangeMin":15,"FRAGMENT_SHADER LOW_FLOAT rangeMax":15,"FRAGMENT_SHADER HIGH_INT precision":0,"FRAGMENT_SHADER HIGH_INT rangeMin":31,"FRAGMENT_SHADER HIGH_INT rangeMax":30,"FRAGMENT_SHADER MEDIUM_INT precision":0,"FRAGMENT_SHADER MEDIUM_INT rangeMin":15,"FRAGMENT_SHADER MEDIUM_INT rangeMax":14,"FRAGMENT_SHADER LOW_INT precision":0,"FRAGMENT_SHADER LOW_INT rangeMin":15,"FRAGMENT_SHADER LOW_INT rangeMax":14}}',
  '16': 'amd64:16',
  '17': 'Chrome',
  '18': '158.0.0.0',
  '19': 'Blink:158.0.0.0',
  '20': 'Linux:x86_64',
  '21': 'zh-CN',
  '22': '1280x720',
  '23': 'Portable Document Format, Portable Document Format',
  '24': '',
  '25': '',
  '26': 'false',
  '27': 'true',
  '29': 'f83d33305b77b35e052e54d7184e00b387b9665b',
  '31': '',
  '32': 'function toDataURL() { [native code] }',
  '33': '"data:image/png;base64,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"',
  '34': 'false',
  '35': 'false',
  '39': '{"key":"window","result":"0:C,1:C,2:C,3:B,4:B,5:B,6:B,7:C,8:B,9:B,10:B,11:B,12:C,13:C,14:C,15:C,16:C,17:C,18:C,19:B,20:B,21:B,22:B,23:B,24:B,25:C,26:B,27:C,28:B,29:B,30:B,31:B,32:B,33:C,34:B,35:C,36:C,37:B,38:B,39:C,40:C,41:C,42:C,43:C,44:C,45:B,46:C,47:B,48:B,49:B,50:B,51:B,52:C,53:C,54:C,55:B,56:B,57:B,58:C,59:C,60:C,61:B,62:B,63:B,64:B,65:C,66:C,67:C,68:C,69:B,70:B,71:B,72:B,73:C,74:B,75:B,76:B,77:C,78:C,79:C,80:C,81:C,82:C,83:C,84:C,85:B,86:B,87:B,88:B,89:B,90:C,91:C,92:C,93:B,94:C,95:C,96:C,97:C,98:C,99:C,100:B,101:C,102:C,103:C,104:C,105:B,106:C,107:C,108:C,109:C,110:C,111:C,112:B,113:C,114:C,115:C,116:C,117:C,118:B,119:B,120:B,121:C,122:C,123:B,124:B"}',
  '40': '469x682',
  '41': '3',
  '42': '',
  '43': '3g',
  '44': '||',
  '45': 'false',
  '46': 'webkit-chrome-',
  '48': '1260,707,484,620',
  '49': '1.5',
  '50': '24',
  '51': 'false',
  '52': '',
  '53': '0',
  '54': '16',
  '55': '',
  '56': '16',
  '57': '89a668e8db264311f9fe758e0008d514afe2bdfa:-8.532466888427734:-24.551183700561523:-8.532466888427734:-24.551183700561523:20.84534454345703:5.110908508300781:29.377811431884766:29.662092208862305,ba0e769e827e82e83fcbd350ce7ea3af704deb79:483.0203552246094:2.797677755355835:483.0203552246094:2.797677755355835:495.8335876464844:32.9997079372406:12.813232421875:30.202030181884766,a8a71bd584750d60e377831639785ac1759814b7:483.0203552246094:607.46435546875:483.0203552246094:607.46435546875:495.8335876464844:637.6663818359375:12.813232421875:30.2020263671875,',
  '58': '4199926547',
  '59': '0',
  '60': 'zh-CN,en-US,en',
  '61': 'true',
  '62': '1',
  '67': '-1',
  '68': '{"acos":1.4473588658278522,"acosh":709.889355822726,"acoshPf":355.291251501643,"asin":0.12343746096704435,"asinh":0.881373587019543,"asinhPf":0.8813735870195429,"atanh":0.5493061443340549,"atanhPf":0.5493061443340549,"atan":0.4636476090008061,"sin":0.8178819121159085,"sinh":1.1752011936438014,"sinhPf":2.534342107873324,"cos":-0.8390715290095377,"cosh":1.5430806348152437,"coshPf":1.5430806348152437,"tan":-1.4214488238747245,"tanh":0.7615941559557649,"tanhPf":0.7615941559557649,"exp":2.718281828459045,"expm1":1.7182818284590453,"expm1Pf":1.718281828459045,"log1p":2.3978952727983707,"log1pPf":2.3978952727983707,"powPI":1.9275814160560206e-50}',
  '69': '',
  '70': '{"architecture":"x86","bitness":"64","brands":[{"brand":"Chromium","version":"158"},{"brand":"Not.A/Brand","version":"24"},{"brand":"Google Chrome","version":"158"}],"fullVersionList":[{"brand":"Chromium","version":"158.0.8127.36"},{"brand":"Not.A/Brand","version":"24.0.0.0"},{"brand":"Google Chrome","version":"158.0.8127.36"}],"mobile":false,"model":"","platform":"Linux","platformVersion":"","uaFullVersion":"158.0.8127.36","wow64":false}',
  '71': '2121655780',
  '72': '1876513358',
  '73': 'https://pd.qq.com/g/pd03068396',
  '74': 'UTF-8',
  '75': '0,0,1,1,0,0,0,1,1,0,1,0',
  '76': '',
  '77': '3849105057',
  '78': '1876513358',
  '79': '',
  '80': '1,0',
  '81': '0,0,0',
  '82': '0,0,0,0,0,0,0',
  '83': '1,1,0,0,0',
  '84': '0,0,18496.100:18136.100:18649.100_19895.100:19628.100:20022.100_21679.100:21537.100:21818.100',
  '85': '{"key":"window","result":"0:B"}',
  '86': '0,1',
  '87': '0',
  '88': 'audioinput,,|videoinput,,|audiooutput,,',
  '89': '{"hooks":[],"defs":["stoken","stoken.value"]}',
  '90': '-1',
  '91': 'null|closed',
  '94': '{"quota":10737627829,"usage":209589,"usageDetails":{"indexedDB":209589}}',
  '95': '{"charging":"1","level":"1"}',
  '96': '{"src":"function getImageData() { [native code] }","stk":"TypeError: Object.prototype.__defineGetter__: Expecting function,    at getImageData.__defineGetter__ (<anonymous>),    at https://qq-web.cdn-go.cn/mp-guild-static/latest/guild-web/TDID-SAAS-buildSign-2.5.6-200506-A862EB2B91486833-1-nolog_20260514202456.js?max_age=2628000:1:201977","prop":"stack,message"}',
  '97': 'debug,error,info,log,warn,dir,dirxml,table,trace,group,groupCollapsed,groupEnd,clear,count,countReset,assert,profile,profileEnd,time,timeLog,timeEnd,timeStamp,context,createTask,memory',
  '98': '{"sp":"1,1,1,1,1","acc":"-1","gyr":"-1"}',
  '4001': 'X11; Linux x86_64',
  '4002': '',
  '4003': '',
};

/**
 * 组装一次 risk 请求用的完整 `deviceObj`。`deviceObj[1]` 必须由调用方给出
 * （来自账号配置的持久 UUID），其余动态位按 SDK 的默认值填空。
 */
export function buildDeviceObject(
  deviceUuid: string,
  overrides: { dfpTicket?: string; mappingTicket?: string } = {},
): Record<string, string> {
  return {
    [DEVICE_UUID_KEY]: deviceUuid,
    [DFP_TICKET_KEY]: overrides.dfpTicket ?? '',
    ...DEVICE_PROFILE,
    [MAPPING_TICKET_KEY]: overrides.mappingTicket ?? '',
  };
}
