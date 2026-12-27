/* eslint-disable @typescript-eslint/no-explicit-any, no-console */

import { Redis } from '@upstash/redis';
import { NextRequest, NextResponse } from 'next/server';

import { getAuthInfoFromCookie } from '@/lib/auth';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * 2.2 拼音搜索索引（Upstash 26 分片 Hash）
 *  - GET  /api/pinyin?q=zx        按全拼 / 首字母前缀查询（如 zhouxun / zx / ycl）
 *  - POST /api/pinyin            客户端把搜索结果 / 推荐片单里的剧名回填到索引
 *
 * Hash key: mtv:py:<首字母>（26 个字母 + 数字分片）
 * field: 剧名；value: JSON { pinyin, initials, year, type, poster, rate }
 */

const KEY_PREFIX = 'mtv:py:';
const MAX_ITEMS = 120;
const MAX_TITLE = 60;

type PinyinEntry = {
  title: string;
  pinyin: string;
  initials: string;
  year: string;
  type: string;
  poster: string;
  rate: string;
};

let redisClient: Redis | null = null;

function getRedis(): Redis {
  if (redisClient) return redisClient;
  const url = process.env.UPSTASH_URL;
  const token = process.env.UPSTASH_TOKEN;
  if (!url || !token) {
    throw new Error('UPSTASH_URL / UPSTASH_TOKEN 未配置');
  }
  redisClient = new Redis({ url, token });
  return redisClient;
}

function str(v: unknown): string {
  return typeof v === 'string' ? v.trim() : '';
}

function cleanTitle(s: string): string {
  return s
    .replace(/[\u200b-\u200f\u202a-\u202e\u2060\ufeff]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/([\u4e00-\u9fff]) +(?=[\u4e00-\u9fff])/g, '$1')
    .slice(0, MAX_TITLE)
    .trim();
}

function parseValue(title: string, raw: unknown): PinyinEntry | null {
  if (raw === null || raw === undefined) return null;
  let obj: any = raw;
  if (typeof raw === 'string') {
    const s = raw.trim();
    if (!s) return null;
    if (s.startsWith('{')) {
      try {
        obj = JSON.parse(s);
      } catch {
        return null;
      }
    } else {
      // 兼容最简格式：全拼|首字母|年份|类型|海报|评分
      const parts = s.split('|');
      return {
        title,
        pinyin: (parts[0] || '').toLowerCase(),
        initials: (parts[1] || '').toLowerCase(),
        year: parts[2] || '',
        type: parts[3] || '',
        poster: parts[4] || '',
        rate: parts[5] || '',
      };
    }
  }
  if (!obj || typeof obj !== 'object') return null;
  const pinyin = str(obj.pinyin ?? obj.p ?? obj['拼音']).toLowerCase();
  const initials = str(obj.initials ?? obj.i ?? obj['首字母']).toLowerCase();
  if (!pinyin && !initials) return null;
  return {
    title,
    pinyin,
    initials,
    year: str(obj.year ?? obj.y ?? obj['年份']),
    type: str(obj.type ?? obj.ty ?? obj['类型']),
    poster: str(obj.poster ?? obj.po ?? obj['海报']),
    rate: str(obj.rate ?? obj.r ?? obj['评分']),
  };
}

function scoreEntry(e: PinyinEntry, q: string): number {
  const py = e.pinyin.toLowerCase();
  const ini = e.initials.toLowerCase();
  if (!py && !ini) return 0;
  if (ini === q) return 120;
  if (py === q) return 115;
  if (ini.startsWith(q)) return 100 - Math.min(20, ini.length - q.length);
  if (py.startsWith(q)) return 90 - Math.min(20, py.length - q.length);
  if (q.length >= 2 && py.includes(q)) return 55;
  if (e.title.toLowerCase().includes(q)) return 50;
  return 0;
}

export async function GET(request: NextRequest) {
  try {
    const auth = getAuthInfoFromCookie(request);
    if (!auth || !auth.username) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    const q = (new URL(request.url).searchParams.get('q') || '')
      .trim()
      .toLowerCase()
      .replace(/\s+/g, '');
    if (!q) return NextResponse.json({ suggestions: [] });
    if (q.length > 40 || !/^[a-z0-9]+$/.test(q)) {
      return NextResponse.json({ suggestions: [] });
    }
    const redis = getRedis();
    const hash = (await redis.hgetall(KEY_PREFIX + q[0])) as
      | Record<string, unknown>
      | null;
    const list: Array<PinyinEntry & { score: number }> = [];
    if (hash) {
      for (const [title, raw] of Object.entries(hash)) {
        const e = parseValue(cleanTitle(title), raw);
        if (!e) continue;
        const score = scoreEntry(e, q);
        if (score > 0) list.push({ ...e, score });
      }
    }
    list.sort(
      (a, b) =>
        b.score - a.score ||
        a.title.length - b.title.length ||
        a.title.localeCompare(b.title, 'zh-CN')
    );
    const suggestions = list.slice(0, 24).map(({ score, ...rest }) => rest);
    return NextResponse.json(
      { suggestions },
      { headers: { 'Cache-Control': 'no-store' } }
    );
  } catch (error) {
    console.error('拼音搜索索引读取失败:', error);
    return NextResponse.json(
      { error: '拼音搜索索引读取失败', suggestions: [] },
      { status: 500 }
    );
  }
}

export async function POST(request: NextRequest) {
  try {
    const auth = getAuthInfoFromCookie(request);
    if (!auth || !auth.username) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    const body: any = await request.json();
    const rawItems: any[] = Array.isArray(body?.items) ? body.items : [];
    const grouped: Record<string, Record<string, string>> = {};
    let count = 0;
    for (const raw of rawItems.slice(0, MAX_ITEMS)) {
      const title = cleanTitle(str(raw?.title));
      const pinyin = str(raw?.pinyin)
        .toLowerCase()
        .replace(/[^a-z0-9]/g, '')
        .slice(0, 120);
      const initials = str(raw?.initials)
        .toLowerCase()
        .replace(/[^a-z0-9]/g, '')
        .slice(0, 60);
      if (!title || !pinyin) continue;
      const first = (pinyin[0] || title[0] || '').toLowerCase();
      if (!/^[a-z0-9]$/.test(first)) continue;
      const entry = {
        pinyin,
        initials: initials || pinyin[0],
        year: str(raw?.year).slice(0, 8),
        type: str(raw?.type).slice(0, 24),
        poster: str(raw?.poster).slice(0, 500),
        rate: str(raw?.rate).slice(0, 8),
      };
      const key = KEY_PREFIX + first;
      grouped[key] = grouped[key] || {};
      grouped[key][title] = JSON.stringify(entry);
      count++;
    }
    const keys = Object.keys(grouped);
    if (keys.length) {
      const redis = getRedis();
      await Promise.all(
        keys.map(async (key) => {
          await redis.hset(key, grouped[key]);
        })
      );
    }
    return NextResponse.json(
      { success: true, count },
      { headers: { 'Cache-Control': 'no-store' } }
    );
  } catch (error) {
    console.error('拼音搜索索引写入失败:', error);
    return NextResponse.json(
      { error: '拼音搜索索引写入失败' },
      { status: 500 }
    );
  }
}
