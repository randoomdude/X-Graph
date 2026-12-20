import { DEMO_DEFAULT_NODE_COUNT, DEMO_NODE_COUNT_OPTIONS } from '../../shared/constants.js';
import type { AccountRecord, DatasetSummary, InteractionRecord } from '../../shared/types.js';
import type { XGraphDb } from '../db.js';

const communities = [
  ['JP Artists', 'atelier', 'イラストレーター 🎨 絵を描いています', '水彩と創作イラスト', '일러스트 작가 • 그림', 'digital painting', '背景美術', 'sketchbook'],
  ['Manga & Touhou', 'gensokyo', '東方Project 漫画と同人誌', '幻想郷の住人 ⛩️ 例大祭', '동방 프로젝트 만화', 'doujin circle', '霊夢と魔理沙', 'manga collector'],
  ['EN/JP Bridge', 'kotoba', '日英翻訳 🌏 日本語勉強中', 'JP↔EN translator | localization', '한일 번역 언어 교환', 'language exchange', '英会話', 'subtitles'],
  ['Tech & Code', 'dev', 'software engineer 💻 open source', 'Web開発とプログラミング', '개발자 오픈소스', 'Rust TypeScript', 'Linux hacker', 'distributed systems'],
  ['Gaming & Speedruns', 'split', 'speedrunner 🎮 PB hunter', 'ゲーム実況 RTA走者', '게임 방송 스피드런', 'Twitch streamer', 'any% runs', 'レトロゲーム'],
  ['Finance & Crypto', 'alpha', 'markets & crypto 📈 BTC ETH', '投資家 米国株と仮想通貨', '주식 투자 비트코인', 'DeFi research', 'onchain data', 'macro trading'],
  ['News & Politics', 'wire', 'journalist 📰 world news', '政治と国際情勢を取材中', '정치 뉴스 기자', 'public policy', 'elections', '外交・経済'],
  ['Cosplay & Photo', 'lens', 'cosplayer 📷 portrait photography', 'コスプレ写真 撮影依頼はDM', '코스프레 사진 촬영', 'studio portraits', 'コミケ撮影', 'mirrorless camera'],
];
const names = ['Haruka', 'Aoi', 'みずき', 'Jin', 'Akira', 'Ren', '지민', 'Luna', 'Kai', '空', 'Ellis', 'Min', 'Rei', '소라', 'Leo', 'Yuki'];
const timestamp = '2022-04-24T00:00:00.000Z';

function mulberry32(seed: number) {
  return () => {
    seed = (seed + 0x6D2B79F5) | 0;
    let x = Math.imul(seed ^ (seed >>> 15), seed | 1);
    x ^= x + Math.imul(x ^ (x >>> 7), x | 61);
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

export function seedDemoDataset(db: XGraphDb, options: { nodeCount?: number; seed?: number } = {}): DatasetSummary {
  const requested = options.nodeCount ?? DEMO_DEFAULT_NODE_COUNT;
  const count = Number.isFinite(requested)
    ? Math.max(2, Math.min(Math.max(...DEMO_NODE_COUNT_OPTIONS), Math.trunc(requested)))
    : DEMO_DEFAULT_NODE_COUNT;
  const random = mulberry32(options.seed ?? 20220424);
  const int = (n: number) => Math.floor(random() * n);
  const pick = <T>(items: T[]) => items[int(items.length)];
  const root = 'demo:you';
  const ids = Array.from({ length: count - 1 }, (_, i) => 'demo:' + String(i + 1).padStart(4, '0'));
  const groups = communities.map((_, g) => ids.filter((_, i) => i % communities.length === g));
  const defaults = { isSynthetic: true, avatarUrl: null, lastProfileAt: timestamp };
  const accounts: Partial<AccountRecord>[] = [{
    ...defaults, id: root, screenName: 'demo_you', name: 'You',
    bio: 'Art, games and code • 日本語とEnglish • 새로운 친구들', friendsCount: ids.length,
    followersCount: ids.length, statusesCount: 3482,
  }];
  const interactions: InteractionRecord[] = [];
  const friends = new Map(ids.map(id => [id, new Set([root])]));
  const followers = new Map(ids.map(id => [id, new Set([root])]));
  ids.forEach((id, i) => {
    const g = i % communities.length;
    const [label, handle, ...topics] = communities[g];
    const bridge = random() < 0.12;
    const other = (g + 1 + int(communities.length - 1)) % communities.length;
    const nickname = pick(names);
    const interest = pick(topics.slice(3));
    accounts.push({
      ...defaults, id, screenName: handle + '_' + (i + 1),
      name: nickname + ' | ' + interest,
      bio: [pick(topics.slice(0, 3)), interest, label, bridge ? communities[other][0] : '']
        .filter(Boolean).join(' • '),
      followersCount: Math.min(2_500_000, Math.floor(140 / Math.pow(1 - random(), 1.35))),
      friendsCount: 160 + int(1600), statusesCount: int(80_000),
    });
    const out = friends.get(id)!;
    const incoming = followers.get(id)!;
    // Internal links have a matching inverse. The rest of each sample is
    // drawn from a community pool of out-of-scope creators and fans.
    for (let k = 0; k < 14; k++) {
      const target = pick(groups[bridge && k < 5 && groups[other].length ? other : g]);
      if (target === id) continue;
      out.add(target);
      followers.get(target)!.add(id);
      if (k < 4) interactions.push({
        sourceId: id, targetId: target, weight: 1 + int(5),
        kind: pick(['like', 'retweet', 'reply', 'mention'] as const),
      });
    }
    for (let k = 0; k < 100; k++) {
      const pool = k < 6 ? 'global' : bridge && k < 38 ? other : g;
      out.add('creator:' + pool + ':' + int(190));
      incoming.add('fan:' + pool + ':' + int(220));
    }
    if (i % 13 === 0) interactions.push({ sourceId: root, targetId: id, weight: 2, kind: 'like' });
  });

  db.transaction(() => {
    db.clearDemo();
    db.upsertAccounts(accounts);
    db.saveRelationIds(root, 'friends', ids, true, timestamp);
    db.saveRelationIds(root, 'followers', ids, true, timestamp);
    for (const id of ids) {
      db.saveRelationIds(id, 'friends', [...friends.get(id)!], false, timestamp);
      db.saveRelationIds(id, 'followers', [...followers.get(id)!], false, timestamp);
    }
    db.saveInteractions(interactions);
  });
  return db.getDatasetSummary();
}
