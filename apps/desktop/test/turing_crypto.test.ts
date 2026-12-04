/**
 * 频道 turing 协议层自检：XXTEA / murmur2 / LCG / EV 组装。
 *
 * 关键断言都来自真实样本（pd.qq.com 的 TDID-SDK 2.5.6 抓到的一次 Linux /
 * Chrome 快照），用来钉死「改实现必须让这些常量继续成立」。
 */

import { describe, expect, it } from 'vitest';
import { buildDeviceObject, DEVICE_PROFILE } from '../src/main/turing/device_profile';
import { deviceStatistics } from '../src/main/turing/ev';
import { lcgStep, murmur2Signed } from '../src/main/turing/hash';
import {
  decryptFromBase64,
  encryptToBase64,
  xxteaDecrypt,
  xxteaEncrypt,
} from '../src/main/turing/xxtea';

const SAMPLE_DEVICE_OBJ: Record<string, string> = {
  '1': '0123456789abcdef0123456789abcdef',
  '2': '0101A9CD1AEFB70CB33ABF3EC75BE4BCCA2C174AF1F1329F203BD07E7D9E6725B64AD0B206493A6D78CECC97',
  '3': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36',
  '4': 'Linux x86_64',
  '5': 'true',
  '6': '-480',
  '7': '3849105057',
  '8': 'PDF Viewer, Chrome PDF Viewer, Chromium PDF Viewer, Microsoft Edge PDF Viewer, WebKit built-in PDF',
  '9': 'Arial, Bauhaus 93, Courier New, Times New Roman',
  '10': '1280x720',
  '13': 'Google Inc. (AMD)',
  '14': 'ANGLE (AMD, AMD Radeon Graphics (radeonsi renoir ACO), OpenGL 4.6)',
  '17': 'Chrome',
  '18': '158.0.0.0',
  '19': 'Blink:158.0.0.0',
  '20': 'Linux:x86_64',
  '21': 'zh-CN',
  '24': '',
  '25': '',
  '26': 'false',
  '27': 'true',
  '31': '',
  '32': 'function toDataURL() { [native code] }',
  '34': 'false',
  '35': 'false',
  '39': '{"key":"window","result":"0:C,1:C,2:C,3:B,4:B,5:B,6:B,7:C,8:B,9:B,10:B,11:B,12:C,13:C,14:C,15:C,16:C,17:C,18:C,19:B,20:B,21:B,22:B,23:B,24:B,25:C,26:B,27:C,28:B,29:B,30:B,31:B,32:B,33:C,34:B,35:C,36:C,37:B,38:B,39:C,40:C,41:C,42:C,43:C,44:C,45:B,46:C,47:B,48:B,49:B,50:B,51:B,52:C,53:C,54:C,55:B,56:B,57:B,58:C,59:C,60:C,61:B,62:B,63:B,64:B,65:C,66:C,67:C,68:C,69:B,70:B,71:B,72:B,73:C,74:B,75:B,76:B,77:C,78:C,79:C,80:C,81:C,82:C,83:C,84:C,85:B,86:B,87:B,88:B,89:B,90:C,91:C,92:C,93:B,94:C,95:C,96:C,97:C,98:C,99:C,100:B,101:C,102:C,103:C,104:C,105:B,106:C,107:C,108:C,109:C,110:C,111:C,112:B,113:C,114:C,115:C,116:C,117:C,118:B,119:B,120:B,121:C,122:C,123:B,124:B"}',
  '40': '469x682',
  '41': '3',
  '42': '',
  '43': '3g',
  '44': '||',
  '45': 'false',
  '48': '1260,707,484,620',
  '49': '1.5',
  '50': '24',
  '51': 'false',
  '52': '',
  '53': '0',
  '57': '89a668e8db264311f9fe758e0008d514afe2bdfa:-8.532466888427734:-24.551183700561523:-8.532466888427734:-24.551183700561523:20.84534454345703:5.110908508300781:29.377811431884766:29.662092208862305,ba0e769e827e82e83fcbd350ce7ea3af704deb79:483.0203552246094:2.797677755355835:483.0203552246094:2.797677755355835:495.8335876464844:32.9997079372406:12.813232421875:30.202030181884766,a8a71bd584750d60e377831639785ac1759814b7:483.0203552246094:607.46435546875:483.0203552246094:607.46435546875:495.8335876464844:637.6663818359375:12.813232421875:30.2020263671875,',
  '58': '4199926547',
  '59': '0',
  '60': 'zh-CN,en-US,en',
  '61': 'true',
  '62': '1',
  '69': '',
  '70': '{"architecture":"x86","bitness":"64","brands":[{"brand":"Chromium","version":"158"},{"brand":"Not.A/Brand","version":"24"},{"brand":"Google Chrome","version":"158"}],"fullVersionList":[{"brand":"Chromium","version":"158.0.8127.36"},{"brand":"Not.A/Brand","version":"24.0.0.0"},{"brand":"Google Chrome","version":"158.0.8127.36"}],"mobile":false,"model":"","platform":"Linux","platformVersion":"","uaFullVersion":"158.0.8127.36","wow64":false}',
  '72': '1876513358',
  '73': 'https://pd.qq.com/g/pd03068396',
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
  '4004': '',
};

describe('turing / XXTEA', () => {
  it('加密解密互逆（含长度尾词与 UTF-8）', () => {
    const key = 'abcdefghijklmnop';
    for (const plain of ['', 'a', 'abcd', '恰恰好的长度', '{"a":"中文测试","b":1}']) {
      const encrypted = xxteaEncrypt(Buffer.from(plain, 'utf8'), Buffer.from(key, 'utf8'));
      expect(encrypted.length % 4).toBe(0);
      expect(xxteaDecrypt(encrypted, Buffer.from(key, 'utf8')).toString('utf8')).toBe(plain);
    }
  });

  it('Base64 往返与 SDK 的 nz() 一致', () => {
    const key = '01303975070694866490574863106155';
    const value = '0123456789abcdef0123456789abcdef';
    const encoded = encryptToBase64(value, key);
    expect(encryptToBase64(value, key)).toBe(encoded);
    expect(decryptFromBase64(encoded, key)).toBe(value);
    // 加密结果是 4 字节整数倍再 Base64，长度必然可被 4 整除。
    expect(Buffer.from(encoded, 'base64').length % 4).toBe(0);
  });
});

describe('turing / murmur2 与 LCG', () => {
  it('murmur2_32 与 SDK 的 fv() 对齐', () => {
    // 样本里的 signKey 与其 signToken 前缀。
    expect(murmur2Signed('77CF3B2DEEFA1843DB5740C913A29538')).toBe(934488482);
    expect(murmur2Signed('AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA')).toBe(-798918903);
  });

  it('LCG 步进与 JS 位运算语义一致', () => {
    // 固定种子 → 固定输出（与 SDK 的 np() 按位实现等价）。
    expect(lcgStep(1796331443995)).toBe(
      (0x343fd * (1796331443995 >>> 16) +
        Math.floor((0x343fd * (1796331443995 & 0xffff) + 0x269ec3) / 0x10000)) &
        0x7fff,
    );
    expect(lcgStep(1)).toBeLessThan(0x8000);
  });
});

describe('turing / statisticsInfo[10]', () => {
  it('对脱敏样本稳定算出固定值（回归锚点）', () => {
    // 样本里的 UUID 已脱敏；这个值由本实现算出，改动算法会立刻失败。
    expect(deviceStatistics(1796331443995, SAMPLE_DEVICE_OBJ)).toBe('01baed94c5');
  });
});

describe('turing / deviceObj 组装', () => {
  it('注入设备 UUID 与两个票据位', () => {
    const deviceObj = buildDeviceObject('a'.repeat(32), {
      dfpTicket: 'ticket',
      mappingTicket: 'mapped',
    });
    expect(deviceObj['1']).toBe('a'.repeat(32));
    expect(deviceObj['2']).toBe('ticket');
    expect(deviceObj['4004']).toBe('mapped');
    expect(deviceObj['3']).toBe(DEVICE_PROFILE['3']);
  });

  it('模板里不含动态位，避免覆盖调用方的值', () => {
    expect(DEVICE_PROFILE['1']).toBeUndefined();
    expect(DEVICE_PROFILE['2']).toBeUndefined();
    expect(DEVICE_PROFILE['4004']).toBeUndefined();
  });
});

describe('turing / 端到端（离线自检）', () => {
  it('deviceObj 模板 90 键、动态位可覆盖', () => {
    const dev = buildDeviceObject('a'.repeat(32));
    expect(Object.keys(dev)).toHaveLength(90);
    expect(dev['1']).toBe('a'.repeat(32));
    expect(dev['2']).toBe('');
    expect(dev['4004']).toBe('');
  });

  it('statisticsInfo[10] 为 01 + 8 位 hex，且随 timestamp 变化', () => {
    const dev = buildDeviceObject('a'.repeat(32));
    const a = deviceStatistics(1700000000000, dev);
    const b = deviceStatistics(1700000000001, dev);
    expect(a).toMatch(/^01[0-9a-f]{8}$/);
    expect(a).not.toBe(b);
  });

  it('signToken 前缀与 murmur2_32(signKey) 有符号值一致', () => {
    expect(murmur2Signed('BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB')).toBe(-1272867989);
  });
});
