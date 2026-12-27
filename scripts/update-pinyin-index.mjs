#!/usr/bin/env node
/* eslint-disable no-console */
/**
 * MoonTV 拼音索引批量构建 / 清洗 / 更新脚本
 *
 * 用法：
 *   node scripts/update-pinyin-index.mjs --write
 *   node scripts/update-pinyin-index.mjs --out app/src/main/assets/pinyin_seed.json --write
 *
 * 环境变量：
 *   UPSTASH_URL        Upstash Redis REST URL（也兼容 UPSTASH_REDIS_REST_URL）
 *   UPSTASH_TOKEN      Upstash Redis REST Token（也兼容 UPSTASH_REDIS_REST_TOKEN）
 *   PINYIN_PRO_PATH    可选，pinyin-pro 安装目录（本地测试用）
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { pinyin, customPinyin } = require(process.env.PINYIN_PRO_PATH || 'pinyin-pro');

// 常见片名里的多音字/专有读法修正
customPinyin({
  '甄嬛传': 'zhen huan zhuan',
  '长相思': 'chang xiang si',
  '水浒传': 'shui hu zhuan',
  '芈月传': 'mi yue zhuan',
  '如懿传': 'ru yi zhuan',
  '还珠格格': 'huan zhu ge ge',
  '再会长江': 'zai hui chang jiang',
  '清平乐': 'qing ping yue',
  '藏海传': 'zang hai zhuan',
  '安乐传': 'an le zhuan',
  '楚乔传': 'chu qiao zhuan',
  '仙剑奇侠传': 'xian jian qi xia zhuan',
  '白蛇传': 'bai she zhuan',
  '射雕英雄传': 'she diao ying xiong zhuan',
  '凡人修仙传': 'fan ren xiu xian zhuan',
  '虹猫蓝兔七侠传': 'hong mao lan tu qi xia zhuan',
  '魁拔妖侠传': 'kui ba yao xia zhuan',
  '少年歌行之暗河传': 'shao nian ge xing zhi an he zhuan',
  '我的三体之章北海传': 'wo de san ti zhi zhang bei hai zhuan',
  '仙武传': 'xian wu zhuan',
  '水果传': 'shui guo zhuan',
  '妖怪传': 'yao guai zhuan',
  '火影忍者疾风传': 'huo ying ren zhe ji feng zhuan',
  '命运之夜前传': 'ming yun zhi ye qian zhuan',
  '我们的箱根驿传': 'wo men de xiang gen yi zhuan',
  '小黄人大眼萌：神偷奶爸前传': 'xiao huang ren da yan meng : shen tou nai ba qian zhuan',
  '乐队的夏天': 'yue dui de xia tian',
});

const KEY_PREFIX = 'mtv:py:';
const TMP_PREFIX = 'mtv:py_tmp:';
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const valueOf = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : '';
};
const WRITE = flag('--write');
const OUT_FILE = valueOf('--out');
const UPSTASH_URL = (
  process.env.UPSTASH_URL || process.env.UPSTASH_REDIS_REST_URL || ''
).replace(/\/+$/, '');
const UPSTASH_TOKEN =
  process.env.UPSTASH_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN || '';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const str = (v) => (typeof v === 'string' ? v.trim() : '');

function normalizeTitle(raw) {
  let s = String(raw ?? '')
    .replace(/[\u200b-\u200f\u202a-\u202e\u2060\ufeff]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  s = s
    .replace(/([\u4e00-\u9fff]) +(?=[\u4e00-\u9fff])/g, '$1')
    .replace(/([\u4e00-\u9fff]) +(?=[，。！？：；、·])/g, '$1')
    .replace(/([，。！？：；、·]) +(?=[\u4e00-\u9fff])/g, '$1');
  return s.slice(0, 60).trim();
}

function makePinyin(title) {
  const full = pinyin(title, { toneType: 'none', type: 'array', v: true })
    .join('')
    .toLowerCase()
    .replace(/ü/g, 'v')
    .replace(/[^a-z0-9]/g, '')
    .slice(0, 120);
  const initials =
    pinyin(title, {
      pattern: 'first',
      toneType: 'none',
      type: 'array',
      v: true,
    })
      .join('')
      .toLowerCase()
      .replace(/[^a-z0-9]/g, '')
      .slice(0, 60) || full.slice(0, 1);
  return { full, initials };
}

// ---------------- 豆瓣热门片源 ----------------

const SEARCH_SOURCES = [
  // 剧集
  { type: 'tv', tag: '热门', pages: 5, label: '电视剧' },
  { type: 'tv', tag: '国产剧', pages: 5, label: '电视剧' },
  { type: 'tv', tag: '美剧', pages: 3, label: '电视剧' },
  { type: 'tv', tag: '韩剧', pages: 3, label: '电视剧' },
  { type: 'tv', tag: '日剧', pages: 3, label: '电视剧' },
  { type: 'tv', tag: '英剧', pages: 3, label: '电视剧' },
  { type: 'tv', tag: '港剧', pages: 3, label: '电视剧' },
  { type: 'tv', tag: '日本动画', pages: 4, label: '动漫' },
  // 电影 / 综艺 / 纪录片
  { type: 'movie', tag: '热门', pages: 5, label: '电影' },
  { type: 'movie', tag: '华语', pages: 3, label: '电影' },
  { type: 'movie', tag: '欧美', pages: 3, label: '电影' },
  { type: 'movie', tag: '韩国', pages: 3, label: '电影' },
  { type: 'movie', tag: '日本', pages: 3, label: '电影' },
  { type: 'movie', tag: '剧情', pages: 3, label: '电影' },
  { type: 'movie', tag: '战争', pages: 2, label: '电影' },
  { type: 'movie', tag: '纪录片', pages: 3, label: '纪录片' },
  { type: 'movie', tag: '短片', pages: 2, label: '电影' },
  // 动画 / 国漫 / 少儿
  { type: 'movie', tag: '动画', pages: 5, label: '动漫' },
  { type: 'movie', tag: '动画片', pages: 4, label: '动漫' },
  { type: 'movie', tag: '国产动画', pages: 5, label: '国产动漫' },
  { type: 'movie', tag: '国漫', pages: 5, label: '国产动漫' },
  { type: 'movie', tag: '国产动漫', pages: 4, label: '国产动漫' },
  { type: 'movie', tag: '番剧', pages: 4, label: '动漫' },
  { type: 'movie', tag: '亲子', pages: 2, label: '少儿' },
  { type: 'movie', tag: '儿童', pages: 3, label: '少儿' },
];

const CURATED_TITLES = [
  // 经典国产剧 / 常用下饭剧
  '西游记', '红楼梦', '三国演义', '水浒传', '还珠格格', '康熙王朝',
  '雍正王朝', '汉武大帝', '大明王朝1566', '武林外传', '家有儿女',
  '爱情公寓', '亮剑', '士兵突击', '我的团长我的团', '闯关东',
  '父母爱情', '甄嬛传', '芈月传', '如懿传', '延禧攻略', '宫锁心玉',
  '步步惊心', '仙剑奇侠传', '仙剑奇侠传三', '楚乔传', '花千骨',
  '三生三世十里桃花', '香蜜沉沉烬如霜', '知否知否应是绿肥红瘦',
  '庆余年', '琅琊榜', '伪装者', '欢乐颂', '人民的名义', '白夜追凶',
  '隐秘的角落', '沉默的真相', '狂飙', '繁花', '漫长的季节', '人世间',
  '大江大河', '山海情', '觉醒年代', '长安十二时辰', '唐朝诡事录',
  '莲花楼', '长相思', '苍兰诀', '星汉灿烂', '梦华录', '藏海传',
  '折腰', '九重紫', '国色芳华',
  // 常见电影
  '哪吒之魔童降世', '哪吒之魔童闹海', '西游记之大圣归来',
  '白蛇：缘起', '长安三万里', '流浪地球', '流浪地球2', '战狼2',
  '你好，李焕英', '满江红', '唐人街探案', '我不是药神', '让子弹飞',
  '霸王别姬', '泰坦尼克号', '阿凡达', '盗梦空间', '星际穿越',
  '肖申克的救赎', '千与千寻', '龙猫',
  // 常见日漫 / 国漫
  '鬼灭之刃', '进击的巨人', '火影忍者', '海贼王', '名侦探柯南',
  '哆啦A梦', '蜡笔小新', '熊出没', '喜羊羊与灰太狼', '猪猪侠',
  '超级飞侠', '汪汪队立大功', '小猪佩奇', '斗破苍穹', '斗罗大陆',
  '凡人修仙传', '一念永恒', '完美世界', '吞噬星空', '遮天', '仙逆',
  '神印王座', '沧元图', '灵笼', '时光代理人', '伍六七', '罗小黑战记',
  '雾山五行', '中国奇谭', '狐妖小红娘', '一人之下', '镇魂街',
  '画江湖之不良人', '少年歌行', '少年白马醉春风', '剑来', '诛仙',
  '眷思量', '天官赐福', '魔道祖师', '全职高手', '全职法师',
  '大王饶命', '师兄啊师兄', '牧神记', '大奉打更人',
];

const HOSTS = [
  'https://movie.douban.com',
  'https://movie.douban.cmliussss.com',
  'https://movie.douban.cmliussss.net',
];

const HOT_SOURCES = [
  {
    kind: 'movie',
    category: '热门',
    type: '全部',
    pages: 2,
    label: '电影',
  },
  { kind: 'tv', category: 'tv', type: 'tv', pages: 2, label: '电视剧' },
  { kind: 'tv', category: 'show', type: 'show', pages: 2, label: '综艺' },
];

const HOT_HOSTS = [
  'https://m.douban.com',
  'https://m.douban.cmliussss.com',
  'https://m.douban.cmliussss.net',
];

async function fetchJsonFromHosts(paths, hosts, referer) {
  let lastErr = null;
  for (const base of hosts) {
    const url = base + paths;
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': UA, Referer: referer },
        signal: AbortSignal.timeout(15000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const text = await res.text();
      return JSON.parse(text);
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr || new Error('fetch failed');
}

async function fetchSearchSource(itemsMap, source) {
  let count = 0;
  for (let p = 0; p < source.pages; p++) {
    const q = `?type=${encodeURIComponent(source.type)}&tag=${encodeURIComponent(
      source.tag
    )}&sort=recommend&page_limit=50&page_start=${p * 50}`;
    try {
      const data = await fetchJsonFromHosts(
        `/j/search_subjects${q}`,
        HOSTS,
        'https://movie.douban.com/'
      );
      const list = Array.isArray(data?.subjects) ? data.subjects : [];
      if (!list.length) break;
      for (const it of list) {
        const title = normalizeTitle(it?.title);
        if (!title) continue;
        if (!itemsMap.has(title)) {
          itemsMap.set(title, {
            title,
            year: '',
            type: source.label,
            poster: str(it?.cover),
            rate: str(it?.rate),
          });
        }
        count++;
      }
      if (list.length < 50) break;
    } catch (e) {
      console.warn(`[warn] 豆瓣列表 ${source.type}/${source.tag} p${p}: ${e.message}`);
      break;
    }
    await sleep(60);
  }
  console.log(`[douban] ${source.type}/${source.tag}: ${count}`);
  return count;
}

async function fetchHotSource(itemsMap, source) {
  let count = 0;
  for (let p = 0; p < source.pages; p++) {
    const start = p * 50;
    const q = `?start=${start}&limit=50&category=${encodeURIComponent(
      source.category
    )}&type=${encodeURIComponent(source.type)}`;
    try {
      const data = await fetchJsonFromHosts(
        `/rexxar/api/v2/subject/recent_hot/${source.kind}${q}`,
        HOT_HOSTS,
        'https://m.douban.com/'
      );
      const list = Array.isArray(data?.items) ? data.items : [];
      if (!list.length) break;
      for (const it of list) {
        const title = normalizeTitle(it?.title);
        if (!title) continue;
        const sub = str(it?.card_subtitle);
        const yearMatch = sub.match(/(19|20)\d{2}/);
        const rating = it?.rating?.value;
        const poster = str(it?.pic?.normal) || str(it?.pic?.large);
        if (!itemsMap.has(title)) {
          itemsMap.set(title, {
            title,
            year: yearMatch ? yearMatch[0] : '',
            type: source.label,
            poster,
            rate:
              typeof rating === 'number' && rating > 0
                ? rating.toFixed(1)
                : '',
          });
        }
        count++;
      }
      if (list.length < 50) break;
    } catch (e) {
      console.warn(`[warn] 豆瓣热榜 ${source.kind}/${source.category}: ${e.message}`);
      break;
    }
    await sleep(60);
  }
  console.log(`[douban] 热榜 ${source.kind}/${source.category}: ${count}`);
  return count;
}

// ---------------- Upstash 读写 ----------------

async function upstashCmd(command, ...params) {
  if (!UPSTASH_URL || !UPSTASH_TOKEN) {
    throw new Error('缺少 UPSTASH_URL / UPSTASH_TOKEN');
  }
  const res = await fetch(UPSTASH_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${UPSTASH_TOKEN}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify([command, ...params]),
    signal: AbortSignal.timeout(30000),
  });
  const data = await res.json();
  if (!res.ok || data?.error) {
    throw new Error(`Upstash ${command} 失败: ${data?.error || res.status}`);
  }
  return data.result;
}

async function upstashPipeline(cmds) {
  if (!cmds.length) return [];
  const res = await fetch(`${UPSTASH_URL}/pipeline`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${UPSTASH_TOKEN}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(cmds),
    signal: AbortSignal.timeout(30000),
  });
  const data = await res.json();
  if (!res.ok || !Array.isArray(data)) {
    throw new Error(`Upstash pipeline 失败: ${JSON.stringify(data)?.slice(0, 200)}`);
  }
  const firstError = data.find((item) => item && item.error);
  if (firstError) {
    throw new Error(`Upstash pipeline 命令失败: ${firstError.error}`);
  }
  return data;
}

async function loadExistingEntries() {
  if (!UPSTASH_URL || !UPSTASH_TOKEN) return [];
  const keys = [];
  let cursor = '0';
  do {
    const res = await upstashCmd('SCAN', cursor, 'MATCH', `${KEY_PREFIX}*`, 'COUNT', '1000');
    cursor = String(res?.[0] ?? '0');
    for (const k of res?.[1] || []) keys.push(k);
  } while (cursor !== '0');
  const uniqueKeys = [...new Set(keys)].filter((k) => !k.startsWith(TMP_PREFIX));
  if (!uniqueKeys.length) return [];

  const hashes = await upstashPipeline(uniqueKeys.map((k) => ['HGETALL', k]));
  const out = [];
  for (let i = 0; i < uniqueKeys.length; i++) {
    const arr = hashes?.[i]?.result;
    if (!Array.isArray(arr)) continue;
    for (let j = 0; j + 1 < arr.length; j += 2) {
      const field = arr[j];
      const raw = arr[j + 1];
      let obj = null;
      try {
        if (typeof raw === 'string' && raw.trim().startsWith('{')) {
          obj = JSON.parse(raw);
        } else if (typeof raw === 'string' && raw.includes('|')) {
          const parts = raw.split('|');
          obj = {
            pinyin: parts[0] || '',
            initials: parts[1] || '',
            year: parts[2] || '',
            type: parts[3] || '',
            poster: parts[4] || '',
            rate: parts[5] || '',
          };
        } else if (raw && typeof raw === 'object') {
          obj = raw;
        }
      } catch {
        obj = null;
      }
      if (!obj || typeof obj !== 'object') continue;
      const title = normalizeTitle(field);
      const py = str(obj.pinyin ?? obj.p ?? obj['拼音']).toLowerCase();
      const ini = str(obj.initials ?? obj.i ?? obj['首字母']).toLowerCase();
      if (!title || (!py && !ini)) continue;
      out.push({
        title,
        year: str(obj.year ?? obj.y ?? obj['年份']),
        type: str(obj.type ?? obj.ty ?? obj['类型']),
        poster: str(obj.poster ?? obj.po ?? obj['海报']),
        rate: str(obj.rate ?? obj.r ?? obj['评分']),
      });
    }
  }
  console.log(`[upstash] 读取已有条目 ${out.length} 条`);
  return out;
}

function expandTitleAliases(rawTitle) {
  const title = normalizeTitle(rawTitle);
  const out = new Set();
  if (title) out.add(title);
  const add = (t) => {
    const n = normalizeTitle(t);
    if (n && n.length >= 2 && n !== title) out.add(n);
  };
  const suffixPatterns = [
    /\s*第[一二三四五六七八九十百零〇0-9]+季$/,
    /\s*第[一二三四五六七八九十百零〇0-9]+部$/,
    /\s*第[一二三四五六七八九十百零〇0-9]+期$/,
    /\s*Season\s*\d+$/i,
    /\s*S\d{1,2}$/i,
    /\s*年番$/,
    /\s*(?:特别篇|番外篇|剧场版|电影版)$/,
  ];
  const seeds = [title];
  for (const re of suffixPatterns) {
    const m = title.match(re);
    if (m && m.index >= 2) {
      const base = title.slice(0, m.index).trim();
      seeds.push(base);
      add(base);
    }
  }
  for (const s of seeds) {
    if (s.includes('·')) {
      const tail = s.split('·').pop().trim();
      if (tail.length >= 2) add(tail);
    }
  }
  return [...out];
}

function buildCatalog(existing, hot) {
  const map = new Map();
  const putOne = (title, meta, preferNew) => {
    const t = normalizeTitle(title);
    if (!t) return;
    const { full, initials } = makePinyin(t);
    if (!full) return;
    const prev = map.get(t);
    if (!prev) {
      map.set(t, {
        title: t,
        pinyin: full,
        initials,
        year: str(meta?.year),
        type: str(meta?.type),
        poster: str(meta?.poster),
        rate: str(meta?.rate),
      });
      return;
    }
    const useNew = (a, b) => {
      if (preferNew) return str(a) || str(b);
      return str(b) || str(a);
    };
    map.set(t, {
      title: t,
      pinyin: full,
      initials,
      year: useNew(meta?.year, prev.year),
      type: useNew(meta?.type, prev.type),
      poster: useNew(meta?.poster, prev.poster),
      rate: useNew(meta?.rate, prev.rate),
    });
  };
  const put = (title, meta, preferNew) => {
    for (const alias of expandTitleAliases(title)) {
      putOne(alias, meta, preferNew);
    }
  };

  for (const e of existing) put(e.title, e, true);
  for (const e of hot.values()) put(e.title, e, false);

  return [...map.values()].sort((a, b) =>
    a.pinyin.localeCompare(b.pinyin) || a.title.localeCompare(b.title, 'zh-CN')
  );
}

async function writeCatalog(entries) {
  const shards = new Map();
  for (const e of entries) {
    const first = (e.pinyin[0] || '').toLowerCase();
    if (!/^[a-z0-9]$/.test(first)) continue;
    if (!shards.has(first)) shards.set(first, []);
    shards.get(first).push(e);
  }

  const tmpKeys = [];
  for (const [shard, list] of shards) {
    const key = TMP_PREFIX + shard;
    tmpKeys.push(key);
    const pairs = [];
    for (const e of list) {
      pairs.push(e.title, JSON.stringify({
        pinyin: e.pinyin,
        initials: e.initials,
        year: e.year,
        type: e.type,
        poster: e.poster,
        rate: e.rate,
      }));
    }
    const cmds = [['DEL', key]];
    for (let i = 0; i < pairs.length; i += 100) {
      cmds.push(['HSET', key, ...pairs.slice(i, i + 100)]);
    }
    for (let i = 0; i < cmds.length; i += 20) {
      await upstashPipeline(cmds.slice(i, i + 20));
    }
  }

  // 原子替换到正式分片
  const renameCmds = [...tmpKeys].map((k) => {
    const shard = k.slice(TMP_PREFIX.length);
    return ['RENAME', k, KEY_PREFIX + shard];
  });
  for (let i = 0; i < renameCmds.length; i += 20) {
    await upstashPipeline(renameCmds.slice(i, i + 20));
  }

  // 清理旧的、已不再使用的分片
  const keepShards = new Set(shards.keys());
  let cursor = '0';
  const stale = [];
  do {
    const res = await upstashCmd('SCAN', cursor, 'MATCH', `${KEY_PREFIX}*`, 'COUNT', '1000');
    cursor = String(res?.[0] ?? '0');
    for (const k of res?.[1] || []) {
      const shard = k.slice(KEY_PREFIX.length);
      if (!keepShards.has(shard)) stale.push(k);
    }
  } while (cursor !== '0');
  if (stale.length) {
    await upstashPipeline(stale.map((k) => ['DEL', k]));
  }
  console.log(`[upstash] 已写入 ${entries.length} 条，分片 ${shards.size} 个`);
}

async function writeSeedFile(file, entries) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const payload = {
    v: 20261227,
    generatedAt: new Date().toISOString(),
    count: entries.length,
    items: entries.map((e) => ({
      t: e.title,
      p: e.pinyin,
      i: e.initials,
      y: e.year,
      ty: e.type,
      po: e.poster,
      r: e.rate,
    })),
  };
  fs.writeFileSync(file, JSON.stringify(payload), 'utf8');
  const kb = (fs.statSync(file).size / 1024).toFixed(0);
  console.log(`[seed] 写入 ${file} (${entries.length} 条, ${kb} KB)`);
}

// ---------------- main ----------------

async function main() {
  const existing = await loadExistingEntries();
  const hot = new Map();
  const sources = process.env.MOONTV_FAST_SEED
    ? SEARCH_SOURCES.slice(0, 8)
    : SEARCH_SOURCES;
  let fetched = 0;
  for (const s of sources) fetched += await fetchSearchSource(hot, s);
  for (const s of HOT_SOURCES) fetched += await fetchHotSource(hot, s);

  for (const title of CURATED_TITLES) {
    const t = normalizeTitle(title);
    if (t && !hot.has(t)) {
      hot.set(t, { title: t, year: '', type: '', poster: '', rate: '' });
    }
  }

  if (fetched < 100) {
    throw new Error(`豆瓣榜单抓取数量过少（${fetched}），已放弃写入以免清空索引`);
  }

  const catalog = buildCatalog(existing, hot);
  console.log(`[index] 合并去重后共 ${catalog.length} 条`);

  if (OUT_FILE) await writeSeedFile(path.resolve(OUT_FILE), catalog);
  if (WRITE) {
    await writeCatalog(catalog);
  } else if (!OUT_FILE) {
    console.log('[dry-run] 未传 --write 或 --out，只检查数据');
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
