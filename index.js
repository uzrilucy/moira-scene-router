// 모이라 스칼라 전용 확장 — moira-scene-router
// 하는 일: 상태 기록(<moira> 태그 재생) · 검사 · 봉인 판정 · 장면 주입
import { extension_settings, getContext } from '../../../extensions.js';
import {
    saveSettingsDebounced, setExtensionPrompt, extension_prompt_types,
    eventSource, event_types,
} from '../../../../script.js';

const EXT = 'moira-scene-router';
const VERSION = '1.5.0';
const BASE = new URL('.', import.meta.url).pathname;
const KEYS = ['moira_index', 'moira_state', 'moira_scene', 'moira_protocol'];

const DEFAULTS = {
    enabled: true,
    cardMatch: '모이라 스칼라',   // 봇카드 표식이 없을 때: 캐릭터 이름에 이 글자가 들어 있으면 작동
    injectIndex: true,            // 인물 색인을 확장이 직접 넣음(확장 모드 월드인포가 없을 때)
    budget: 6000,                 // 응답당 주입 목표(토큰 추정)
    maxNpc: 4,
    sceneDepth: 4,
    protocolDepth: 0,
    aiNameFallback: true,         // 직전 AI 응답에 이름이 나온 인물도 빈자리가 있으면 넣음
    autoRegex: true,              // 상태 태그 숨김 정규식 자동 설치
    statusWindow: true,           // 마지막 AI 메시지 아래 상태창
    swOpen: false,                // 상태창 펼친 채로 시작
    imageBase: 'https://uzrilucy.github.io/MOIRA_SCALA/', // 파티원 얼굴 이미지 (비우면 이니셜)
    defaultRoute: 'newcomer',
};

const BOND_NAME = ['모름', '안면', '아는 사이', '신뢰', '깊은 신뢰', '특별한 사이'];
const BOND_EN = ['stranger', 'acquainted', 'familiar', 'trusted', 'deeply trusted', 'someone special'];
const TRUTH_KEYS = ['truth-1', 'truth-2', 'outside-time', 'dying'];
const SEAL_LIST = ['limen', 'truth-1', 'truth-2', 'outside-time', 'dying', 'way', 'kirien', 'regina', 'noi', 'gregor', 'healing-record', 'vacancy', 'pantheon-true'];
const EVENTS = ['party-formed', 'first-test-clear', 'class-up', 'arena-duel', 'limen-pass', 'told-by-apostle', 'heard-truth', 'kirien-exposed', 'oath-witnessed', 'niko-unmasked', 'name-called'];
const MEMORY_NAME = ['빈 손', '감각', '얼굴', '이름'];
const MEMORY_DIRECTIVE = [
    '',
    'Memory fragment (stage 1, senses): give {{user}} one nameless flash: a campfire crackle, someone\'s big laugh, backs walking ahead. No names, no faces.',
    'Memory fragment (stage 2, faces): {{user}} feels, for a moment, that they once stood among six faces. Faces only, no names, no cause.',
    'Memory fragment (stage 3, name): {{user}} remembers their own old name and the day they left. Keep it intimate; do not resolve everything at once.',
];
const ROUTE_EN = { newcomer: 'new door-born (Cohort intake)', fruit: 'fruit-born climber', free: 'free setup', reborn: 'reincarnation of the vacant seat' };
const ROUTE_KO = { newcomer: '신입 문객', fruit: '과실자', free: '자유', reborn: '빈자리의 환생' };
const YEAR_DAYS = 360, COHORT_DAYS = 180;

let D = null;            // 확장 데이터
let NPC = {};            // id → npc
let FLOOR = {};          // n → floor
let MATCHERS = [];       // {id, re, as}
let lastBuild = null;    // 마지막 주입 결과(패널 미리보기)

// ───────────────────────── 설정
function S() {
    // 같은 객체를 계속 써야 설정 변경이 사라지지 않는다
    const cur = extension_settings[EXT] || (extension_settings[EXT] = {});
    for (const [k, v] of Object.entries(DEFAULTS)) if (!(k in cur)) cur[k] = v;
    return cur;
}

// ───────────────────────── 데이터
async function loadData() {
    const res = await fetch(BASE + 'data/moira.dat', { cache: 'no-cache' });
    if (!res.ok) throw new Error('모이라 데이터를 읽지 못했어요: ' + res.status);
    D = await unwrapData(await res.text());
    NPC = {}; FLOOR = {}; MATCHERS = [];
    for (const n of D.npcs) NPC[n.id] = n;
    for (const f of D.floors) FLOOR[f.n] = f;
    for (const n of D.npcs) {
        const pats = [...n.match.map(p => ({ pat: p, as: null })), ...(n.alias || [])];
        for (const { pat, as } of pats) {
            let re;
            const m = /^\/(.*)\/([a-z]*)$/s.exec(pat);
            try { re = m ? new RegExp(m[1], m[2] || '') : new RegExp(escapeRe(pat)); } catch { continue; }
            MATCHERS.push({ id: n.id, re, as });
        }
        // 영문 이름도 받음
        if (n.en) MATCHERS.push({ id: n.id, re: new RegExp('\\b' + escapeRe(n.en.split(' ')[0]) + '\\b'), as: null });
    }
}
// 공개 저장소에서 봉인 설정이 그대로 보이지 않게 감싼 데이터를 푼다 (base64 → XOR → gzip)
async function unwrapData(txt) {
    const KEY = new TextEncoder().encode('moira-scala:seven-climbed');
    const bin = Uint8Array.from(atob(txt.trim()), c => c.charCodeAt(0));
    for (let i = 0; i < bin.length; i++) bin[i] ^= KEY[i % KEY.length];
    const stream = new Blob([bin]).stream().pipeThrough(new DecompressionStream('gzip'));
    return JSON.parse(await new Response(stream).text());
}
const escapeRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// ───────────────────────── 상태
function initState() {
    return {
        route: null, gen: 601, year: 300, day: 1,
        floor: 1, maxFloor: 1, place: '', cls: '', skills: ['이동', '인벤토리', '시스템'], cond: '',
        rank: null, rankManual: false,
        party: [], firstParty: [], met: [], here: [],
        bond: {}, bondNote: {}, romance: {},
        seals: [], memory: 0, clues: [], events: [], godMet: [], godSure: {},
        arena: 0, flags: {}, baseFloor: null, tierAdj: 0, turns: 0,
        warnings: [], oneShot: [],
    };
}

const tierOf = maxFloor => Math.min(10, 1 + Math.floor(Math.max(1, maxFloor) / 10));
// 과실자는 태어난 마을에서 1차로 시작한다(그 층 아래 안식층은 세지 않음). 자유 시작은 tier: 로 맞출 수 있다.
const tierFor = (S, maxFloor = S.maxFloor) => Math.max(1, Math.min(10, tierOf(maxFloor) - Math.floor((S.baseFloor || 0) / 10) + (S.tierAdj || 0)));
const ageNow = (n, S) => n.age == null ? null : n.age + Math.floor((S.day - 1) / YEAR_DAYS) + (S.flags['age+' + n.id] || 0);
const isMinor = (n, S) => !!n.minor && (ageNow(n, S) ?? 99) < 19;
const has = (arr, v) => arr.includes(v);
const add = (arr, v) => { if (!arr.includes(v)) arr.push(v); };
const del = (arr, v) => { const i = arr.indexOf(v); if (i >= 0) arr.splice(i, 1); };
const godBond = (S, min) => D.gods.some(g => (S.bond[g] || 0) >= min);
const apostleBond = (S, min) => D.apostles.some(a => (S.bond[a] || 0) >= min);
const clueCount = (S, list) => list.filter(c => S.clues.includes(c)).length;

function resolveId(raw) {
    if (!raw) return null;
    let s = String(raw).trim().replace(/^[+\-]/, '').trim();
    const lower = s.toLowerCase();
    if (NPC[lower]) return { id: lower, as: null };
    if (lower === 'noi' || s === '노이') return { id: 'niko', as: 'noi' };
    for (const m of MATCHERS) if (m.re.test(s)) return { id: m.id, as: m.as };
    return null;
}

function parseTag(text) {
    if (!text) return null;
    const all = [...String(text).matchAll(/<moira>([\s\S]*?)<\/moira>/gi)];
    if (!all.length) return null;
    const body = all[all.length - 1][1];
    const out = [];
    for (const line of body.split(/\r?\n/)) {
        const m = /^\s*([A-Za-z\-]+)\s*[:：]\s*(.*?)\s*$/.exec(line);
        if (m) out.push([m[1].toLowerCase(), m[2]]);
    }
    return out;
}

function listOps(v) {
    // "+kael -iska" / "kael, iska" / "+kael, -iska"
    const items = v.split(/[,\s]+/).filter(Boolean);
    const signed = items.some(x => /^[+\-]/.test(x));
    return { signed, items: items.map(x => ({ sign: x[0] === '-' ? '-' : '+', name: x.replace(/^[+\-]/, '') })) };
}

const ORDER = ['route', 'gen', 'year', 'maxfloor', 'floor', 'day'];
function applyTag(S, kv, opt) {
    const W = msg => S.warnings.push(msg);
    kv = [...kv].sort((a, b) => (ORDER.indexOf(a[0]) + 1 || 99) - (ORDER.indexOf(b[0]) + 1 || 99));
    for (const [k, vRaw] of kv) {
        const v = vRaw.trim();
        if (!v && k !== 'cond' && k !== 'place') continue;
        switch (k) {
            case 'route': {
                const r = v.toLowerCase();
                if (opt.init && ROUTE_EN[r]) S.route = r; else if (!opt.init) W(`route 변경은 첫 장면에서만 받아요 (${v})`);
                break;
            }
            case 'gen': if (opt.init) S.gen = parseInt(v) || S.gen; break;
            case 'tier': if (opt.init) { const t = parseInt(v); if (t >= 1 && t <= 10) S.tierWant = t; } break;
            case 'year': if (opt.init) S.year = parseInt(v) || S.year; break;
            case 'day': {
                const n = parseInt(v.replace('+', ''));
                if (Number.isNaN(n)) break;
                if (/^\+/.test(v)) S.day += n; else if (n >= S.day || opt.init) S.day = n; else W(`날짜는 거꾸로 가지 않아요 (day ${n})`);
                break;
            }
            case 'floor': case 'maxfloor': {
                const n = parseInt(v);
                if (!(n >= 1 && n <= 100)) break;
                if (k === 'maxfloor') { if (opt.init) { S.maxFloor = n; } break; }
                if (opt.init) { S.floor = n; S.maxFloor = Math.max(S.maxFloor, n); break; }
                if (n > 60 && !has(S.seals, 'limen')) { W(`${n}층은 리멘 봉인이 열려야 갈 수 있어요`); break; }
                if (n > S.maxFloor + 1) { W(`${S.floor}층에서 ${n}층으로 건너뛰기는 받지 않았어요 (최고 ${S.maxFloor}층)`); break; }
                if (n !== S.floor) { S.here = [...S.party]; S.flags.noiOnScene = false; S.place = ''; }
                S.floor = n; S.maxFloor = Math.max(S.maxFloor, n);
                break;
            }
            case 'place': S.place = v; break;
            case 'cond': S.cond = v; break;
            case 'cls': case 'class': S.cls = v; break;
            case 'skill': case 'skills': {
                for (const it of listOps(v).items) {
                    const nm = it.name.replace(/[「」]/g, '');
                    if (it.sign === '-') del(S.skills, nm); else add(S.skills, nm);
                }
                break;
            }
            case 'party': case 'here': case 'firstparty': {
                const { signed, items } = listOps(v);
                const ids = []; const target = k === 'party' ? S.party : k === 'here' ? S.here : null;
                for (const it of items) {
                    const r = resolveId(it.name);
                    if (!r) { if (!/^(none|없음|-)$/i.test(it.name)) W(`모르는 인물 id: ${it.name}`); continue; }
                    if (k === 'here' && r.id === 'niko') S.flags.noiOnScene = it.sign === '-' ? false : r.as === 'noi' || S.flags.noiOnScene;
                    ids.push([it.sign, r.id]);
                }
                if (k === 'firstparty') { if (!S.firstParty.length || opt.init) S.firstParty = ids.map(x => x[1]); break; }
                if (!signed) target.length = 0;
                for (const [sign, id] of ids) {
                    if (NPC[id]?.deceased) continue;
                    if (sign === '-') del(target, id); else { add(target, id); add(S.met, id); if (!S.bond[id]) S.bond[id] = 1; }
                }
                if (k === 'party') for (const id of S.party) add(S.here, id);
                break;
            }
            case 'bond': {
                const [head, ...noteParts] = v.split('|');
                const note = noteParts.join('|').trim();
                const m = /^\s*(\S+)\s+([+\-]?\d)/.exec(head);
                if (!m) break;
                const r = resolveId(m[1]); if (!r) { W(`bond: 모르는 인물 ${m[1]}`); break; }
                let lv = /^[+\-]/.test(m[2]) ? (S.bond[r.id] || 0) + parseInt(m[2]) : parseInt(m[2]);
                lv = Math.max(0, Math.min(5, lv));
                if (lv === 5 && !note && !S.bondNote[r.id]) { W(`${NPC[r.id].ko}: 5단계는 한 줄 기록이 있어야 받아요`); lv = 4; }
                S.bond[r.id] = lv; add(S.met, r.id);
                if (note) S.bondNote[r.id] = note;
                break;
            }
            case 'romance': {
                const [head, ...noteParts] = v.split('|');
                const note = noteParts.join('|').trim();
                const m = /^\s*(\S+)\s*(on|off|\+|-|true|false)?/i.exec(head);
                if (!m) break;
                const r = resolveId(m[1]); if (!r) break;
                const off = /^(off|-|false)$/i.test(m[2] || '');
                if (off) { delete S.romance[r.id]; break; }
                if (isMinor(NPC[r.id], S)) { W(`${NPC[r.id].ko}: 미성년이라 로맨스 표시를 막았어요`); break; }
                if (NPC[r.id].deceased) break;
                S.romance[r.id] = note || S.romance[r.id] || '로맨스 감정';
                break;
            }
            case 'clue': {
                for (const it of listOps(v).items) {
                    if (D.clues[it.name]) add(S.clues, it.name); else W(`목록에 없는 단서는 버렸어요: ${it.name}`);
                }
                break;
            }
            case 'event': {
                for (const it of listOps(v).items) {
                    const e = it.name.toLowerCase();
                    const gm = /^god-met:(\w+)$/.exec(e);
                    if (gm) { if (D.gods.includes(gm[1])) { add(S.godMet, gm[1]); add(S.met, gm[1]); } else W(`god-met: 판테온이 아니에요 (${gm[1]})`); continue; }
                    if (!EVENTS.includes(e)) { W(`목록에 없는 이벤트는 버렸어요: ${e}`); continue; }
                    if (e === 'name-called' && S.route !== 'reborn') continue;
                    if (e === 'limen-pass' && S.maxFloor < 60) { W('limen-pass는 60층에 닿은 뒤에만 받아요'); continue; }
                    if (e === 'arena-duel') S.arena++;
                    add(S.events, e);
                    if (e === 'first-test-clear' && !S.firstParty.length && S.party.length) S.firstParty = [...S.party];
                }
                break;
            }
            case 'sure': {
                const m = /^\s*(\S+)\s+([0-2])/.exec(v);
                if (m && S.route === 'reborn') { const r = resolveId(m[1]); if (r && D.gods.includes(r.id)) S.godSure[r.id] = parseInt(m[2]); }
                break;
            }
            default: break;
        }
    }
}

function evalSeals(S) {
    const o = new Set(S.seals);
    const open = k => o.has(k);
    const set = k => o.add(k);
    // 환생 기억 단계 (먼저 계산; 봉인 일부가 기억에 묶임)
    if (S.route === 'reborn') {
        let m = S.memory;
        if (m < 1 && clueCount(S, ['white-flower', 'gray-name', 'staff-47', 'temple-ruin', 'lantern']) >= 2) m = 1;
        if (m === 1 && (S.godMet.length >= 2 || godBond(S, 3))) m = 2;
        if (m === 2 && (has(S.events, 'name-called') || S.maxFloor >= 80)) m = 3;
        S.memory = m;
    }
    for (let pass = 0; pass < 3; pass++) {
        if (S.maxFloor >= 60 && has(S.events, 'limen-pass')) set('limen');
        if (open('limen') || has(S.events, 'told-by-apostle') || S.memory >= 2) set('truth-1');
        if (open('truth-1') && has(S.events, 'heard-truth') && (godBond(S, 3) || apostleBond(S, 3))) set('truth-2');
        if (clueCount(S, ['gar-iska', 'jabar-mira', 'river-62', 'letter-82']) >= 2) set('outside-time');
        if (open('truth-2') && (clueCount(S, ['fruit-decline', 'heartbeat', 'forest-76', 'aster-record']) >= 2 || S.maxFloor >= 66)) set('dying');
        if ((S.bond.kirien || 0) >= 4 && (has(S.events, 'kirien-exposed') || open('limen'))) set('kirien');
        if (has(S.events, 'oath-witnessed') || (S.bond.regina || 0) >= 4) set('regina');
        if ((S.bond.niko || 0) >= 4 || has(S.events, 'niko-unmasked') || S.memory >= 2) set('noi');
        if (clueCount(S, ['crystal-58', 'procession-54', 'nadia-ice', 'kirien-report']) >= 2) set('gregor');
        if (clueCount(S, ['cecilia-seal', 'dex-memory', 'philo-original']) >= 2) set('healing-record');
        if (S.memory >= 3 || (open('truth-2') && godBond(S, 4))) set('vacancy');
        if (open('truth-1')) set('pantheon-true');
    }
    for (const n of D.npcs) if ((S.bond[n.id] || 0) >= 4) set('npc-' + n.id);
    S.seals = [...o];
    S.truth = TRUTH_KEYS.filter(k => o.has(k)).length;
}

function calcRank(S) {
    if (S.rankManual) return;
    const score = S.maxFloor + Math.min(10, S.arena) * 1.5;
    if (score < 40) { S.rank = null; return; }
    S.rank = Math.max(1, Math.min(100, Math.round(100 - (score - 40) * 5)));
}

// 채팅 전체를 처음부터 다시 읽어 상태를 만든다 (스와이프·삭제·수정에 자동으로 맞춰짐)
function replay(messages) {
    const S0 = initState();
    let S = S0, prev = null, seenUser = false, aiAfterUser = 0;
    const route0 = S1get().defaultRoute;
    for (let i = 0; i < messages.length; i++) {
        const m = messages[i];
        if (!m || m.is_system) continue;
        if (m.is_user) { seenUser = true; continue; }
        if (seenUser) aiAfterUser++;
        S.turns = aiAfterUser;
        const kv = parseTag(m.mes);
        const before = JSON.stringify(S);
        S.warnings = []; S.oneShot = [];
        const init = !seenUser || (S.route === 'free' && aiAfterUser <= 1);
        if (kv) applyTag(S, kv, { init });
        if (init) {
            if (S.route === 'fruit' && S.baseFloor == null) S.baseFloor = S.floor >= 10 ? S.floor : 0;
            if (S.tierWant) { S.tierAdj = 0; S.tierAdj = S.tierWant - tierFor(S); delete S.tierWant; }
        }
        if (!S.firstParty.length && S.party.length && S.maxFloor >= 10 && JSON.parse(before).maxFloor < 10) S.firstParty = [...S.party];
        if (!S.route && (seenUser || kv)) S.route = S.route || route0;
        const patch = m.extra?.moira_patch;
        if (patch) applyPatch(S, patch);
        evalSeals(S);
        calcRank(S);
        prev = JSON.parse(before);
        S._prev = init ? null : { maxFloor: prev.maxFloor, memory: prev.memory, seals: prev.seals, day: prev.day, route: prev.route };
    }
    if (!S.route) S.route = route0;
    evalSeals(S); calcRank(S);
    S.oneShot = buildOneShots(S);
    return S;
}
const S1get = () => S();

function applyPatch(S, patch) {
    for (const [k, v] of Object.entries(patch)) {
        if (k in S && !['warnings', 'oneShot', '_prev'].includes(k)) S[k] = structuredClone(v);
        if (k === 'rank') S.rankManual = v !== null && v !== '';
    }
}

function buildOneShots(S) {
    const out = [];
    // 시작 장면 지시: 클래스를 받기 전까지 계속 붙는다
    if (!S.cls) {
        if (S.route === 'newcomer') out.push('When {{user}} chooses to open the Door, show a System window granting {{user}} a 1st-tier class that fits who {{user}} is (line, rarity, 2-3 skills), and write cls: and skill: lines in the tag.');
        if (S.route === 'reborn') out.push('When {{user}} chooses to open the Door: the System grants «Saint Stella» (세인트 스텔라), Heal line, UNIQUE, 1st tier, to {{user}}, its skills still unreadable. In that same instant the grey name in the Zero list vanishes from every System window in the tower; cut briefly to the six gods above Floor 60, each seeing it (Alric: resentment, Niko: joy, Valerian: fear, Vartan: protectiveness, Ceres: looking away, Aster: testing). Write cls: 「세인트 스텔라」 · 치유 · 고유 in the tag.');
        if (S.route === 'fruit') out.push('When {{user}} eats the Fate Fruit of the chosen line, show a System window granting a 1st-tier class of that line (never unique), and write cls: and skill: lines in the tag.');
    }
    if (S.route === 'free' && !S.turns) out.push('Free start: build the opening from {{user}}\'s setup. In the tag write gen (cohort, door-born only), floor, maxFloor, tier (if given), place, cls and skill as the setup states; invent nothing the setup leaves open beyond what the scene needs.');
    const P = S._prev; if (!P) return out;
    const prevTier = tierFor(S, P.maxFloor), tier = tierFor(S);
    if (tier > prevTier) out.push(`Class advancement: {{user}} has reached rest floor ${Math.floor(S.maxFloor / 10) * 10} for the first time. Show the System window announcing Tier ${tier} for {{user}}'s class, with one new skill that fits it; add it with skill: in the tag.`);
    if (S.route === 'reborn' && S.memory > (P.memory || 0)) out.push(MEMORY_DIRECTIVE[S.memory]);
    const newly = S.seals.filter(k => !(P.seals || []).includes(k) && !k.startsWith('npc-'));
    if (newly.length) out.push(`The story has just reached sealed ground (${newly.join(', ')}). Let it surface only where it naturally fits; never dump it all at once.`);
    const c0 = Math.floor((P.day - 1) / COHORT_DAYS), c1 = Math.floor((S.day - 1) / COHORT_DAYS);
    if (c1 > c0) out.push(`Today the Tower summons Cohort ${601 + c1}: about 100 newcomers wake before the Door on Floor 1. Word spreads through the villages.`);
    if (S.route === 'reborn' && P.day <= 1 && S.day >= 2) out.push('Since yesterday the whole tower talks of it: the gray name in the Zero list has vanished. No one knows why, and no one connects it to {{user}}.');
    return out;
}

// ───────────────────────── 장면 고르기
function namesIn(text) {
    const out = [];
    if (!text) return out;
    for (const m of MATCHERS) if (m.re.test(text)) { if (!out.find(x => x.id === m.id)) out.push({ id: m.id, as: m.as }); }
    return out;
}

function pickScene(S, lastUser, lastAi) {
    const want = [];
    const push = (id, why, as) => { if (!NPC[id] || NPC[id].deceased) return; const f = want.find(x => x.id === id); if (f) { if (as) f.as = as; return; } want.push({ id, why, as }); };
    for (const id of S.party) push(id, 'party');
    for (const id of S.here) push(id, 'here', id === 'niko' && S.flags.noiOnScene ? 'noi' : null);
    for (const r of namesIn(lastUser)) push(r.id, 'user', r.as);
    if (S1get().aiNameFallback) for (const r of namesIn(lastAi)) if (!NPC[r.id].god) push(r.id, 'ai', r.as);
    return want;
}

// ───────────────────────── 주입 만들기
const tok = s => Math.ceil((s || '').length / 3.2);

function floorCard(S, n, full = true) {
    const f = FLOOR[n]; if (!f) return null;
    let pub = f.s0;
    if (!pub && f.locked && has(S.seals, f.locked.seal)) pub = f.locked.text;
    if (!pub) return null;
    if (!full) {
        const gate = /^(Gate:[^\n]*)/m.exec(pub);
        return `[Next floor] ${n} — ${f.name}${gate ? '\n' + gate[1] : ''}`;
    }
    return pub;
}

function npcBlock(S, w, deepText) {
    const n = NPC[w.id];
    const parts = [];
    const noiLocked = w.as === 'noi' && !has(S.seals, 'noi');
    if (noiLocked) {
        parts.push(`[On scene as 'Noi' (노이)] A flower-seller boy from the Templum streets, clumsy 존댓말. Play him as Noi only. His real identity below is HIDDEN; nobody on scene knows it.`);
    }
    if (!noiLocked) {
        parts.push(n.core);
        // 외모는 처음 만날 때(관계 1 이하)나 외모 이야기가 나올 때만
        if (n.look && ((S.bond[n.id] || 0) <= 1 || /외모|생김|모습|옷차림|차림새|얼굴|머리카락|눈동자|키가|look/.test(deepText || ''))) parts.push('- ' + n.look);
        // 예시 대사: 두 줄 + 마음을 연 뒤(관계 3 이상)의 세 번째 줄
        const qs = (n.quotes || []).slice(0, (S.bond[n.id] || 0) >= 3 ? 3 : 2);
        if (qs.length) parts.push('[Sample Quotes — reference only, never copy]\n' + qs.map(q => '- ' + q).join('\n'));
    }
    if (isMinor(n, S) === false && n.minor) parts.push(`(${n.ko} is now 19+ in-sim; the MINOR line no longer applies.)`);
    const wantDeep = deepText && n.deep && (n.deepKeys || []).some(k => deepText.includes(k));
    const lv = S.bond[n.id] || 0;
    let rel = `Relation with {{user}}: bond ${lv} (${BOND_EN[lv]})`;
    if (S.bondNote[n.id]) rel += ` — ${S.bondNote[n.id]}`;
    if (S.romance[n.id] && !isMinor(n, S)) rel += `. Romance: yes — ${S.romance[n.id]}`;
    else if (isMinor(n, S)) rel += '. Minor: no romance and no romantic subtext.';
    if (S.party.includes(n.id)) rel += '. In {{user}}\'s party.';
    if (S.firstParty.includes(n.id)) rel += ' First-party comrade.';
    return { id: n.id, pub: parts.join('\n') + '\n' + rel, deep: wantDeep ? n.deep : '', noiLocked };
}

function buildInjection(S, coreChat) {
    const st = S1get();
    let lastUser = '', lastAi = '';
    for (let i = coreChat.length - 1; i >= 0; i--) {
        const m = coreChat[i]; if (!m || m.is_system) continue;
        if (m.is_user && !lastUser) lastUser = m.mes || '';
        if (!m.is_user && !lastAi) lastAi = (m.mes || '').replace(/<moira>[\s\S]*?<\/moira>/gi, '');
        if (lastUser && lastAi) break;
    }
    const recent = lastUser + '\n' + lastAi;
    const wide = coreChat.filter(m => m && !m.is_system).slice(-4).map(m => (m.mes || '').replace(/<moira>[\s\S]*?<\/moira>/gi, '')).join('\n');

    // 1) 상태 한 줄
    const f = FLOOR[S.floor];
    const nm = id => NPC[id] ? NPC[id].en : id;
    const stateParts = [
        `Moira Year ${S.year + Math.floor((S.day - 1) / YEAR_DAYS)}, Day ${S.day}`,
        `Floor ${S.floor}${f ? ' «' + f.name + '»' : ''} (highest reached ${S.maxFloor})`,
        S.place ? `Place: ${S.place}` : null,
        `{{user}}: ${ROUTE_EN[S.route] || S.route}${S.route === 'fruit' ? '' : ', Cohort ' + S.gen}, Tier ${tierFor(S)}${S.cls ? ' class ' + S.cls : ''}`,
        S.cond ? `Condition: ${S.cond}` : null,
        `Rank: ${S.rank ? '#' + S.rank : 'outside the public 100'}`,
        `Party: ${S.party.length ? S.party.map(nm).join(', ') : 'none'}`,
        S.firstParty.length ? `First party (System record): ${S.firstParty.map(nm).join(', ')}` : null,
        S.route === 'reborn' ? `Memory stage ${S.memory}/3` + (Object.keys(S.godSure).length ? `; gods' certainty: ${Object.entries(S.godSure).map(([g, v]) => nm(g) + ' ' + v).join(', ')}` : '') : null,
    ].filter(Boolean);
    const stateTxt = `[Moira State]\n${stateParts.join(' · ')}`;

    // 2) 장면
    const want = pickScene(S, lastUser, lastAi);
    const blocks = want.map(w => ({ ...npcBlock(S, w, recent), w }));
    const curCard = floorCard(S, S.floor);
    const showNext = (S.floor % 10 === 9 || S.floor % 10 === 0) && S.floor < 100;
    let nextCard = showNext ? floorCard(S, S.floor + 1, false) : null;

    // 용어(공개) — 키워드
    const topics = D.topics.filter(t => t.keys.some(k => recent.includes(k))).map(t => t.s0);

    // 숨김(S1) · 환생 · 해금(S2)
    const hidden = [], unsealed = [];
    if (f?.s1) hidden.push(`Floor ${S.floor}: ${f.s1}`);
    if (S.route === 'reborn' && f?.reborn) hidden.push(`Floor ${S.floor} (reincarnation route): ${f.reborn}`);
    for (const s2 of f?.s2 || []) if (has(S.seals, s2.seal)) unsealed.push(`Floor ${S.floor}: ${s2.text}`);
    const npcHidden = {}, npcUnsealed = {};
    for (const b of blocks) {
        const n = NPC[b.id];
        const h = [];
        if (b.noiLocked) h.push(`Noi is Niko the Shadow God in disguise. ${n.core}`);
        if (n.s1) h.push(n.s1);
        if (S.route === 'reborn' && n.reborn) h.push('(reincarnation route) ' + n.reborn);
        if (h.length) npcHidden[b.id] = `${n.en}: ${h.join(' ')}`;
        const u = (n.s2 || []).filter(x => has(S.seals, x.seal)).map(x => x.text);
        if (u.length) npcUnsealed[b.id] = `${n.en}: ${u.join(' ')}`;
    }
    for (const t of D.truths) if (has(S.seals, t.seal)) unsealed.push(t.text);

    // 예산 맞추기
    const maxNpc = Math.max(1, st.maxNpc | 0);
    let use = blocks.slice(0, maxNpc);
    const offstage = blocks.slice(maxNpc).map(b => NPC[b.id].en);
    let withDeep = true, withTopics = true, withNext = true;
    const compose = () => {
        const out = [];
        out.push('[Moira Scene — reference for portrayal. Sample quotes are reference only; never copy them.]');
        if (curCard) out.push(curCard);
        if (withNext && nextCard) out.push(nextCard);
        for (const b of use) out.push(b.pub + (withDeep && b.deep ? '\n' + b.deep : ''));
        if (offstage.length) out.push(`Also present (see Cast Index only): ${offstage.join(', ')}`);
        if (withTopics) out.push(...topics);
        const hid = [...hidden, ...use.map(b => npcHidden[b.id]).filter(Boolean)];
        if (hid.length) out.push(D.hiddenDirective + '\n' + hid.map(x => '- ' + x).join('\n'));
        const uns = [...unsealed, ...use.map(b => npcUnsealed[b.id]).filter(Boolean)];
        if (uns.length) out.push('[UNSEALED — the story has reached these truths. A fitting character may speak of them when natural; never all at once.]\n' + uns.map(x => '- ' + x).join('\n'));
        return out.join('\n\n');
    };
    let scene = compose();
    const protocol = buildProtocol(S, use.map(b => b.id));
    const fixed = tok(stateTxt) + tok(protocol) + tok(S.oneShot.join('\n'));
    const over = () => tok(scene) + fixed > st.budget;
    if (over()) { withDeep = false; scene = compose(); }
    if (over()) { withTopics = false; scene = compose(); }
    if (over()) { withNext = false; scene = compose(); }
    while (over() && use.length > 1) { offstage.unshift(NPC[use[use.length - 1].id].en); use = use.slice(0, -1); scene = compose(); }

    const one = S.oneShot.length ? '\n\n[This response only]\n' + S.oneShot.map(x => '- ' + x).join('\n') : '';
    return {
        index: st.injectIndex ? buildIndex(S, wide, use.map(b => b.id)) : '',
        state: stateTxt,
        scene,
        protocol: protocol + one,
        meta: { npcs: use.map(b => b.id + (b.deep && withDeep ? '+과거' : '') + (b.noiLocked ? '(노이)' : '')), offstage, tokens: tok(scene) + fixed, topics: topics.length, withDeep, withNext },
    };
}

// 인물 색인: 전체 명단을 통으로 넣지 않고, 지금 상황에서 만날 법한 인물만 고른다
//  · 한 줄 전부: 파티·장면 인물, 만난 적 있는 인물, 최근 언급된 인물, 거점이 가까운 층(±4)의 인물, 첫 시험 중인 동기
//  · 이름만: 최근 대화에 나온 파티·세력·마을 이름에 딸린 인물, 갈 수 있는 범위 안 거점(±12층)의 인물, 판테온(칭호)
//  · 나머지는 넣지 않는다
const LINE = {};
function indexLine(id) { if (!LINE[id]) { const i = D.index.find(x => x.id === id); LINE[id] = i ? `- ${id} · ${i.name}: ${i.line}` : ''; } return LINE[id]; }
function buildIndex(S, recent, sceneIds) {
    const full = new Set(), names = new Set();
    const homes = n => (n.home === 'c601' ? [1, 10] : n.home || []);
    for (const id of [...S.party, ...S.here, ...sceneIds]) full.add(id);
    for (const [id, v] of Object.entries(S.bond)) if (v >= 1) full.add(id);
    for (const r of namesIn(recent)) full.add(r.id);
    const cohort = S.gen === 601 && S.route !== 'fruit';
    for (const n of D.npcs) {
        if (n.god) continue;
        if (n.home === 'c601') { if (cohort && S.floor <= 10) full.add(n.id); else if (cohort) names.add(n.id); continue; }
        const hs = homes(n);
        if (hs.some(h => Math.abs(h - S.floor) <= 4 && (h <= 60 || has(S.seals, 'limen')))) full.add(n.id);
        else if (hs.some(h => Math.abs(h - S.floor) <= 12 && h <= S.maxFloor + 3 && (h < 60 || S.maxFloor >= 55))) names.add(n.id);
    }
    for (const [kw, ids] of Object.entries(D.groups || {})) if (recent.includes(kw)) for (const id of ids) names.add(id);
    // 고인 엘리는 반걸음이 장면에 있을 때만
    if (!['lyle', 'kana', 'dor', 'michel'].some(x => full.has(x))) { full.delete('elly'); names.delete('elly'); }
    for (const id of full) names.delete(id);
    const gods = D.gods.filter(g => !full.has(g));
    const fullLines = [...full].filter(id => NPC[id] && !(id === 'niko' && S.flags.noiOnScene && !has(S.seals, 'noi'))).map(indexLine).filter(Boolean);
    const nameList = [...names].filter(id => NPC[id]).map(id => `${id} ${NPC[id].en}`);
    const godList = gods.map(id => `${id} ${(NPC[id].keys[1] || '')}`);
    const out = ['[Cast Index — fixed NPCs {{user}} knows or may meet here; id first. Other fixed NPCs exist in the tower but are not listed now.]'];
    if (fullLines.length) out.push(...fullLines);
    if (nameList.length) out.push('- Elsewhere nearby (name only): ' + nameList.join(' · '));
    out.push('- Pantheon (feared gods, known by title): ' + godList.join(' · '));
    return out.join('\n');
}

function buildProtocol(S, sceneIds) {
    const onScene = new Set([...sceneIds, ...S.party]);
    const scenesGod = [...onScene].filter(id => D.gods.includes(id));
    const scenesApostle = [...onScene].filter(id => D.apostles.includes(id));
    const clues = Object.entries(D.clues).filter(([k, c]) => !S.clues.includes(k) && (c.floors === 'always' || (Array.isArray(c.floors) && c.floors.includes(S.floor)) || c.npcs.some(n => onScene.has(n))));
    if (S.route !== 'reborn') { const i = clues.findIndex(c => c[0] === 'lantern'); if (i >= 0) clues.splice(i, 1); }
    const ev = ['party-formed', 'arena-duel'];
    if (S.floor <= 10 && !S.events.includes('first-test-clear')) ev.push('first-test-clear');
    if (S.floor >= 60) ev.push('limen-pass');
    if (scenesApostle.length) ev.push('told-by-apostle');
    if ((scenesGod.length || scenesApostle.length) && S.seals.includes('truth-1')) ev.push('heard-truth');
    if (onScene.has('kirien')) ev.push('kirien-exposed');
    if (onScene.has('regina')) ev.push('oath-witnessed');
    if (onScene.has('niko')) ev.push('niko-unmasked');
    for (const g of scenesGod) if (!(g === 'niko' && S.flags.noiOnScene && !S.seals.includes('noi'))) ev.push('god-met:' + g);
    if (S.route === 'reborn' && scenesGod.length) ev.push('name-called');
    const lines = [
        '[State Tag] At the very end of the response, if anything changed, add one block listing only what changed, one field per line, then nothing after it:',
        '<moira>',
        'day: +1 (when a day passes) · floor: N · place: short place',
        'party: +id / -id · here: +id / -id (who is on scene now; NPC ids from the Cast Index)',
        'bond: id 0-5 | one-line note of where the relationship stands',
        'romance: id on | note (only when romantic feeling truly begins) · romance: id off',
        'cond: {{user}}\'s condition in words · skill: +name',
        'clue: id · event: id',
        '</moira>',
        'Omit the block if nothing changed. Never mention it in prose. Do not write floor numbers above the highest reached +1.',
    ];
    if (clues.length) lines.push('Clues possible here (write only if it happens on screen): ' + clues.map(([k, c]) => `${k} = ${c.hint}`).join(' / '));
    lines.push('Events possible here (only if it happens on screen): ' + ev.join(', '));
    if (S.route === 'reborn' && scenesGod.length) lines.push('sure: godId 0-2 (how certain that god is that {{user}} is the one who left: 0 doubt, 1 sure, 2 they recognize each other).');
    return lines.join('\n');
}

// ───────────────────────── ST 연결
// 작동 판정: ① 채팅별 직접 설정 → ② 봇카드 표식(data.extensions.moira_scala) → ③ 캐릭터 이름
function activeReason() {
    const st = S1get();
    if (!st.enabled || !D) return null;
    const ctx = getContext();
    const meta = ctx.chatMetadata || {};
    if (meta.moira_force === false) return null;
    if (meta.moira_force === true) return '이 채팅에서 직접 켬';
    if (ctx.groupId) return null;
    const ch = ctx.characters?.[ctx.characterId];
    if (!ch) return null;
    if (ch.data?.extensions?.moira_scala_lite) return null; // 라이트판 카드에서는 쉰다
    if (ch.data?.extensions?.moira_scala) return '봇카드 표식';
    if (st.cardMatch && String(ch.name || '').includes(st.cardMatch)) return '캐릭터 이름';
    return null;
}
const isActive = () => !!activeReason();

function clearPrompts() { for (const k of KEYS) setExtensionPrompt(k, '', extension_prompt_types.IN_PROMPT, 0); }

function currentState(messages) {
    const ctx = getContext();
    return replay(messages || ctx.chat || []);
}

globalThis.moiraSceneRouterInterceptor = async function (chat, contextSize, abort, type) {
    try {
        if (!isActive() || type === 'quiet') { clearPrompts(); return; }
        let core = chat;
        // 스와이프·재생성: 다시 쓰는 AI 메시지는 상태에서 뺀다
        if ((type === 'swipe' || type === 'regenerate') && core.length && !core[core.length - 1].is_user) {
            const ctxChat = getContext().chat;
            if (core[core.length - 1] === ctxChat[ctxChat.length - 1]) core = core.slice(0, -1);
        }
        const st = S1get();
        const state = replay(core);
        const inj = buildInjection(state, core);
        const R = 0; // system
        setExtensionPrompt('moira_index', inj.index, extension_prompt_types.IN_PROMPT, 0, false, R);
        setExtensionPrompt('moira_state', inj.state, extension_prompt_types.IN_CHAT, st.sceneDepth, false, R);
        setExtensionPrompt('moira_scene', inj.scene, extension_prompt_types.IN_CHAT, st.sceneDepth, false, R);
        setExtensionPrompt('moira_protocol', type === 'impersonate' ? '' : inj.protocol, extension_prompt_types.IN_CHAT, st.protocolDepth, false, R);
        lastBuild = { at: new Date().toLocaleTimeString(), type, state, inj };
        saveSnapshot(state);
        renderPanel();
    } catch (e) {
        console.error('[moira]', e);
        toastr?.error?.('모이라 확장 오류: ' + e.message);
    }
};

function saveSnapshot(state) {
    const ctx = getContext();
    if (!ctx.chatMetadata) return;
    const snap = structuredClone(state); delete snap._prev; delete snap.oneShot;
    ctx.chatMetadata.moira_state = snap;
    if (typeof ctx.saveMetadataDebounced === 'function') ctx.saveMetadataDebounced(); else ctx.saveMetadata?.();
}

// 상태창 등 다른 곳에서 쓰도록
globalThis.MoiraSceneRouter = {
    version: VERSION,
    getState: () => (D ? currentState() : null),
    data: () => D,
    names: { BOND_NAME, MEMORY_NAME, ROUTE_KO },
    tierOf, tierFor,
};

// ───────────────────────── 정규식 자동 설치
function ensureRegex() {
    if (!S1get().autoRegex) return;
    const list = extension_settings.regex = extension_settings.regex || [];
    const want = [
        { id: 'moira-hide-tag', scriptName: '[모이라] 상태 태그 화면에서 숨김', findRegex: '/<moira>[\\s\\S]*?(?:<\\/moira>|$)/gi', replaceString: '', trimStrings: [], placement: [2], disabled: false, markdownOnly: true, promptOnly: false, runOnEdit: true, substituteRegex: 0, minDepth: null, maxDepth: null },
        { id: 'moira-strip-old-tag', scriptName: '[모이라] 지난 상태 태그 프롬프트에서 빼기', findRegex: '/<moira>[\\s\\S]*?<\\/moira>/gi', replaceString: '', trimStrings: [], placement: [2], disabled: false, markdownOnly: false, promptOnly: true, runOnEdit: true, substituteRegex: 0, minDepth: 3, maxDepth: null },
        {"id": "moira-sys-join", "scriptName": "[모이라] 시스템 창 ① 이어진 줄 합치기", "findRegex": "/(?<=「SYSTEM」[^\\n]*)\\n[ \\t]*「SYSTEM」[ \\t]*/g", "replaceString": "<br>", "trimStrings": [], "placement": [2], "disabled": false, "markdownOnly": true, "promptOnly": false, "runOnEdit": true, "substituteRegex": 0, "minDepth": null, "maxDepth": null},
        {"id": "moira-sys-box", "scriptName": "[모이라] 시스템 창 ② 꾸미기", "findRegex": "/^[ \\t]*「SYSTEM」[ \\t]*(.+)$/gm", "replaceString": "<div style=\"position:relative;margin:14px auto;max-width:520px;padding:12px 18px 13px;border:1px solid #343c62;border-radius:2px;background:radial-gradient(1px 1px at 14% 22%,rgba(255,246,220,.5),transparent 60%),radial-gradient(1px 1px at 86% 30%,rgba(255,246,220,.35),transparent 60%),radial-gradient(1.3px 1.3px at 70% 82%,rgba(255,246,220,.3),transparent 60%),radial-gradient(120% 90% at 50% -20%,#222b4e,transparent 60%),linear-gradient(180deg,#141a30,#0a0d1a);box-shadow:inset 0 0 0 3px #0a0d1a,inset 0 0 0 4px rgba(226,199,135,.14),0 6px 18px rgba(0,0,0,.3);color:#f0eadc;font-size:.93em;line-height:1.7;text-align:center;word-break:keep-all\"><span style=\"position:absolute;top:-1px;left:-1px;width:12px;height:12px;border:1px solid #e2c787;border-right:0;border-bottom:0\"></span><span style=\"position:absolute;top:-1px;right:-1px;width:12px;height:12px;border:1px solid #e2c787;border-left:0;border-bottom:0\"></span><span style=\"position:absolute;bottom:-1px;left:-1px;width:12px;height:12px;border:1px solid #e2c787;border-right:0;border-top:0\"></span><span style=\"position:absolute;bottom:-1px;right:-1px;width:12px;height:12px;border:1px solid #e2c787;border-left:0;border-top:0\"></span><div style=\"display:flex;align-items:center;gap:10px;margin:0 0 8px\"><span style=\"flex:1;height:1px;background:linear-gradient(90deg,transparent,#6e5d3b 60%,#a88d57)\"></span><span style=\"font-family:Cinzel,'Cormorant Garamond','Times New Roman',serif;font-size:10px;font-weight:600;letter-spacing:.42em;padding-left:.42em;color:#e2c787;white-space:nowrap\">✦ SYSTEM</span><span style=\"flex:1;height:1px;background:linear-gradient(270deg,transparent,#6e5d3b 60%,#a88d57)\"></span></div><div>$1</div></div>", "trimStrings": [], "placement": [2], "disabled": false, "markdownOnly": true, "promptOnly": false, "runOnEdit": true, "substituteRegex": 0, "minDepth": null, "maxDepth": null},
        {"id": "moira-greet-guide", "scriptName": "[모이라] 그리팅 ① 시작 안내 꾸미기", "findRegex": "/\\[\\[모이라:안내\\]\\]/g", "replaceString": "<div style=\"position:relative;max-width:540px;margin:4px auto;padding:22px 20px 18px;border-radius:2px;background:linear-gradient(180deg,#151b31,#0a0d1a);border:1px solid #343c62;box-shadow:inset 0 0 0 3px #0a0d1a,inset 0 0 0 4px rgba(226,199,135,.14);color:#f0eadc;text-align:center;word-break:keep-all;line-height:1.6\"><span style=\"position:absolute;top:-1px;left:-1px;width:12px;height:12px;border:1px solid #e2c787;border-right:0;border-bottom:0\"></span><span style=\"position:absolute;top:-1px;right:-1px;width:12px;height:12px;border:1px solid #e2c787;border-left:0;border-bottom:0\"></span><span style=\"position:absolute;bottom:-1px;left:-1px;width:12px;height:12px;border:1px solid #e2c787;border-right:0;border-top:0\"></span><span style=\"position:absolute;bottom:-1px;right:-1px;width:12px;height:12px;border:1px solid #e2c787;border-left:0;border-top:0\"></span><div style=\"font-family:Cinzel,'Cormorant Garamond','Times New Roman',serif;font-size:10px;letter-spacing:.5em;padding-left:.5em;color:#e2c787;opacity:.85\">THE TOWER OF A HUNDRED FLOORS</div><div style=\"font-size:2em;font-weight:800;letter-spacing:.12em;margin:8px 0 0;color:#f6ebcf\">모이라 스칼라</div><div style=\"font-family:Cinzel,'Cormorant Garamond','Times New Roman',serif;font-size:.8em;letter-spacing:.38em;padding-left:.38em;color:#e2c787;margin-bottom:14px\">MOIRA SCALA</div><div style=\"font-size:.9em;color:#d6d0c2;margin:0 auto 18px;max-width:420px\">고유한 차원에 홀로 선 백 층의 탑, 모이라.<br>탑은 반년마다 여러 세계에서 백 명을 불러 문 앞에 세운다.<br>열 번째 층의 마을까지 닿는 사람은 스물에서 서른.<br>공개된 기록은 58층에서 멈췄고, 60층 위로는 아무도 가지 못한다.<br>떠돌이 악단은 오래된 노래를 부른다. <i style=\"color:#e2c787\">일곱이 올랐고, 여섯이 내려왔네.</i></div><div style=\"display:flex;align-items:center;gap:10px;margin:0 0 10px\"><span style=\"flex:1;height:1px;background:linear-gradient(90deg,transparent,#6e5d3b 60%,#a88d57)\"></span><span style=\"font-family:Cinzel,'Cormorant Garamond','Times New Roman',serif;font-size:10px;font-weight:600;letter-spacing:.42em;padding-left:.42em;color:#e2c787;white-space:nowrap\">CHOOSE YOUR START</span><span style=\"flex:1;height:1px;background:linear-gradient(270deg,transparent,#6e5d3b 60%,#a88d57)\"></span></div><div style=\"font-size:.8em;color:#9aa0bd;margin:-2px 0 6px\">이 메시지를 옆으로 넘겨 시작 장면을 고르세요</div><div style=\"display:flex;gap:12px;align-items:baseline;padding:8px 2px;border-bottom:1px solid #222944;text-align:left\"><span style=\"font-family:Cinzel,'Cormorant Garamond','Times New Roman',serif;color:#e2c787;font-size:.85em;min-width:1.8em\">01</span><span style=\"min-width:0\"><b style=\"color:#f0eadc\">신입 문객</b><br><span style=\"font-size:.84em;color:#9aa0bd\">601기로 소집되어 1층 문 앞에서 깨어난다. 가장 기본이 되는 시작.</span></span></div><div style=\"display:flex;gap:12px;align-items:baseline;padding:8px 2px;border-bottom:1px solid #222944;text-align:left\"><span style=\"font-family:Cinzel,'Cormorant Garamond','Times New Roman',serif;color:#e2c787;font-size:.85em;min-width:1.8em\">02</span><span style=\"min-width:0\"><b style=\"color:#f0eadc\">과실자</b><br><span style=\"font-size:.84em;color:#9aa0bd\">탑에서 나고 자란 사람. 10층 프리마에서 운명의 과실을 고르는 날 아침.</span></span></div><div style=\"display:flex;gap:12px;align-items:baseline;padding:8px 2px;border-bottom:1px solid #222944;text-align:left\"><span style=\"font-family:Cinzel,'Cormorant Garamond','Times New Roman',serif;color:#e2c787;font-size:.85em;min-width:1.8em\">03</span><span style=\"min-width:0\"><b style=\"color:#f0eadc\">자유</b><br><span style=\"font-size:.84em;color:#9aa0bd\">기수, 층, 클래스, 관계를 직접 정해서 시작한다. 첫 메시지에 설정을 적는다.</span></span></div><div style=\"display:flex;gap:12px;align-items:baseline;padding:8px 2px;border-bottom:1px solid #222944;text-align:left\"><span style=\"font-family:Cinzel,'Cormorant Garamond','Times New Roman',serif;color:#e2c787;font-size:.85em;min-width:1.8em\">04</span><span style=\"min-width:0\"><b style=\"color:#f0eadc\">빈자리의 환생</b><br><span style=\"font-size:.84em;color:#9aa0bd\">601기로 깨어나지만, 이 탑이 처음이 아닌 사람.</span></span></div><div style=\"height:16px\"></div><div style=\"display:flex;align-items:center;gap:10px;margin:0 0 10px\"><span style=\"flex:1;height:1px;background:linear-gradient(90deg,transparent,#6e5d3b 60%,#a88d57)\"></span><span style=\"font-family:Cinzel,'Cormorant Garamond','Times New Roman',serif;font-size:10px;font-weight:600;letter-spacing:.42em;padding-left:.42em;color:#e2c787;white-space:nowrap\">BEFORE YOU CLIMB</span><span style=\"flex:1;height:1px;background:linear-gradient(270deg,transparent,#6e5d3b 60%,#a88d57)\"></span></div><div style=\"display:flex;gap:10px;padding:5px 0;text-align:left;font-size:.86em\"><b style=\"flex:none;min-width:4.6em;color:#e2c787;font-weight:600\">시스템 창</b><span style=\"color:#d6d0c2\">클래스, 전직, 파티 기록 같은 탑의 알림은 「SYSTEM」 상자로 떠요.</span></div><div style=\"display:flex;gap:10px;padding:5px 0;text-align:left;font-size:.86em\"><b style=\"flex:none;min-width:4.6em;color:#e2c787;font-weight:600\">상태창</b><span style=\"color:#d6d0c2\">마지막 응답 아래 막대를 누르면 층, 클래스, 파티, 관계가 펼쳐져요.</span></div><div style=\"display:flex;gap:10px;padding:5px 0;text-align:left;font-size:.86em\"><b style=\"flex:none;min-width:4.6em;color:#e2c787;font-weight:600\">이동</b><span style=\"color:#d6d0c2\">한 번 오른 층은 언제든 내려갈 수 있어요. 새 층은 한 층씩, 시련을 넘어야 열려요.</span></div><div style=\"display:flex;gap:10px;padding:5px 0;text-align:left;font-size:.86em\"><b style=\"flex:none;min-width:4.6em;color:#e2c787;font-weight:600\">파티</b><span style=\"color:#d6d0c2\">9층은 파티로만 넘을 수 있어요. 첫 파티는 시스템에 영원히 기록돼요.</span></div><div style=\"margin-top:16px;padding-top:12px;border-top:1px solid #262d4b;font-size:.84em;color:#9aa0bd\">등탑자들은 헤어질 때 이렇게 인사해요.<br><b style=\"color:#e2c787;letter-spacing:.08em\">\"모이라 스칼라.\"</b> 오래 오르기를. 답은 짧게, <b style=\"color:#e2c787\">\"스칼라.\"</b></div></div>", "markdownOnly": true, "promptOnly": false, "trimStrings": [], "placement": [2], "disabled": false, "runOnEdit": true, "substituteRegex": 0, "minDepth": null, "maxDepth": null},
        {"id": "moira-greet-start", "scriptName": "[모이라] 그리팅 ② 장면 카드 꾸미기", "findRegex": "/\\[\\[START\\|([^|\\]]*)\\|([^|\\]]*)\\|([^|\\]]*)\\|([^|\\]]*)\\|([^|\\]]*)\\|([^|\\]]*)\\|([^|\\]]*)\\]\\]/g", "replaceString": "<div style=\"position:relative;max-width:520px;margin:4px auto 18px;padding:14px 18px 15px;border-radius:2px;background:linear-gradient(180deg,#151b31,#0a0d1a);border:1px solid #343c62;box-shadow:inset 0 0 0 3px #0a0d1a,inset 0 0 0 4px rgba(226,199,135,.14);color:#f0eadc;text-align:center;word-break:keep-all\"><span style=\"position:absolute;top:-1px;left:-1px;width:12px;height:12px;border:1px solid #e2c787;border-right:0;border-bottom:0\"></span><span style=\"position:absolute;top:-1px;right:-1px;width:12px;height:12px;border:1px solid #e2c787;border-left:0;border-bottom:0\"></span><span style=\"position:absolute;bottom:-1px;left:-1px;width:12px;height:12px;border:1px solid #e2c787;border-right:0;border-top:0\"></span><span style=\"position:absolute;bottom:-1px;right:-1px;width:12px;height:12px;border:1px solid #e2c787;border-left:0;border-top:0\"></span><div style=\"display:flex;align-items:center;gap:10px;margin:0 0 10px\"><span style=\"flex:1;height:1px;background:linear-gradient(90deg,transparent,#6e5d3b 60%,#a88d57)\"></span><span style=\"font-family:Cinzel,'Cormorant Garamond','Times New Roman',serif;font-size:10px;font-weight:600;letter-spacing:.42em;padding-left:.42em;color:#e2c787;white-space:nowrap\">START $1</span><span style=\"flex:1;height:1px;background:linear-gradient(270deg,transparent,#6e5d3b 60%,#a88d57)\"></span></div><div style=\"font-size:1.25em;font-weight:700;letter-spacing:.06em;margin-bottom:6px\">$2</div><div style=\"display:flex;justify-content:center;flex-wrap:wrap;gap:6px 14px;font-size:.8em;color:#9aa0bd;margin-bottom:10px\"><span><b style=\"font-family:Cinzel,'Cormorant Garamond','Times New Roman',serif;color:#e2c787;font-weight:600;margin-right:6px\">$3</b>$4</span><span>$5</span></div><div style=\"font-size:.86em;color:#cfc8b8;line-height:1.7;padding-top:9px;border-top:1px solid #262d4b\">$6<br>$7</div></div>", "markdownOnly": true, "promptOnly": false, "trimStrings": [], "placement": [2], "disabled": false, "runOnEdit": true, "substituteRegex": 0, "minDepth": null, "maxDepth": null},
        {"id": "moira-greet-strip", "scriptName": "[모이라] 그리팅 표식 프롬프트에서 빼기", "findRegex": "/[ \\t]*\\[\\[(?:START\\|[^\\]\\n]*|모이라:안내)\\]\\][ \\t]*\\n*/g", "replaceString": "", "markdownOnly": false, "promptOnly": true, "trimStrings": [], "placement": [2], "disabled": false, "runOnEdit": true, "substituteRegex": 0, "minDepth": null, "maxDepth": null},
    ];
    let changed = false;
    for (const w of want) {
        const old = list.find(x => x.id === w.id);
        if (!old) { list.push(w); changed = true; }
        else if (old.replaceString !== w.replaceString || old.findRegex !== w.findRegex) { Object.assign(old, { findRegex: w.findRegex, replaceString: w.replaceString }); changed = true; }
    }
    if (changed) { saveSettingsDebounced(); toastr?.info?.('모이라 정규식(상태 태그 숨김·시스템 창·그리팅)을 설치했어요. 새로고침하면 화면에 적용돼요.'); }
}

// ───────────────────────── 패널
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const pips = (n, max, cls) => Array.from({ length: max }, (_, i) => `<i class="${cls}${i < n ? ' on' : ''}"></i>`).join('');

function panelHtml() {
    return `
<div id="moira_panel" class="moira-panel">
 <div class="inline-drawer">
  <div class="inline-drawer-toggle inline-drawer-header">
   <b class="ms-title"><span class="ms-crest">✦</span>모이라 스칼라 · 장면 라우터</b>
   <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
  </div>
  <div class="inline-drawer-content">
   <div class="ms-card">
    <div class="ms-status" id="moira_status"></div>
    <div id="moira_view"></div>
   </div>

   <details class="ms-sec"><summary>설정</summary>
    <div class="ms-sec-body">
     <div class="ms-field"><span class="ms-lab">이 채팅</span>
      <select id="moira_force" class="text_pole ms-in"><option value="auto">자동 판정</option><option value="on">항상 켜기</option><option value="off">끄기</option></select></div>
     <div class="ms-field"><span class="ms-lab">캐릭터 이름</span><input id="moira_cardMatch" class="text_pole ms-in" type="text"></div>
     <div class="ms-field"><span class="ms-lab">얼굴 이미지 주소</span><input id="moira_imageBase" class="text_pole ms-in" type="text" placeholder="비우면 이니셜만"></div>
     <div class="ms-field"><span class="ms-lab">기본 시작 유형</span>
      <select id="moira_defaultRoute" class="text_pole ms-in"><option value="newcomer">신입 문객</option><option value="fruit">과실자</option><option value="free">자유</option><option value="reborn">빈자리의 환생</option></select></div>
     <div class="ms-field"><span class="ms-lab">장면 예산</span><input id="moira_budget" class="text_pole ms-in ms-num" type="number" min="1500" step="250"><span class="ms-unit">토큰</span></div>
     <div class="ms-field"><span class="ms-lab">장면 인물</span><input id="moira_maxNpc" class="text_pole ms-in ms-num" type="number" min="1" max="6"><span class="ms-unit">명까지</span></div>
     <div class="ms-field"><span class="ms-lab">장면 깊이</span><input id="moira_sceneDepth" class="text_pole ms-in ms-num" type="number" min="0" max="10"></div>
     <label class="ms-check"><input type="checkbox" id="moira_enabled"><span>확장 켜기</span></label>
     <label class="ms-check"><input type="checkbox" id="moira_injectIndex"><span>인물 색인 넣기</span></label>
     <label class="ms-check"><input type="checkbox" id="moira_aiName"><span>직전 응답에 나온 이름도 장면에 넣기</span></label>
     <label class="ms-check"><input type="checkbox" id="moira_autoRegex"><span>태그 숨김 정규식 자동 설치</span></label>
     <label class="ms-check"><input type="checkbox" id="moira_sw"><span>상태창 보이기 (마지막 응답 아래)</span></label>
    </div>
   </details>

   <details class="ms-sec"><summary>상태 직접 고치기</summary>
    <div class="ms-sec-body">
     <p class="ms-note">바꿀 값만 JSON으로 적고 [적용]을 누르면 마지막 메시지에 고정돼요. 그 메시지를 지우거나 다시 쓰면 함께 사라져요.</p>
     <textarea id="moira_patch" class="text_pole ms-code" rows="6" placeholder='{"floor": 12, "party": ["kael","iska"], "bond": {"kael": 3}}'></textarea>
     <div class="ms-btns"><div id="moira_apply" class="menu_button">적용</div><div id="moira_fill" class="menu_button">현재 값 불러오기</div><div id="moira_unpatch" class="menu_button">마지막 고침 취소</div></div>
    </div>
   </details>

   <details class="ms-sec"><summary>마지막 주입 미리보기</summary>
    <div class="ms-sec-body"><pre id="moira_preview" class="ms-pre">아직 생성하지 않았어요.</pre></div>
   </details>
   <div class="ms-foot">v${VERSION} · 데이터 ${D ? D.npcs.length + '명 · ' + D.floors.length + '층' : '불러오는 중'}</div>
  </div>
 </div>
</div>`;
}

function bindPanel() {
    const st = S1get();
    const $ = sel => document.querySelector(sel);
    const bindChk = (id, key) => { const el = $(id); el.checked = !!st[key]; el.addEventListener('change', () => { st[key] = el.checked; saveSettingsDebounced(); renderPanel(); }); };
    const bindVal = (id, key, num) => { const el = $(id); el.value = st[key]; el.addEventListener('change', () => { st[key] = num ? Number(el.value) : el.value; saveSettingsDebounced(); renderPanel(); }); };
    bindChk('#moira_enabled', 'enabled'); bindChk('#moira_injectIndex', 'injectIndex'); bindChk('#moira_aiName', 'aiNameFallback'); bindChk('#moira_autoRegex', 'autoRegex'); bindChk('#moira_sw', 'statusWindow'); document.querySelector('#moira_sw').addEventListener('change', renderStatusWindow);
    bindVal('#moira_cardMatch', 'cardMatch'); bindVal('#moira_budget', 'budget', true); bindVal('#moira_maxNpc', 'maxNpc', true); bindVal('#moira_sceneDepth', 'sceneDepth', true); bindVal('#moira_defaultRoute', 'defaultRoute'); bindVal('#moira_imageBase', 'imageBase'); document.querySelector('#moira_imageBase').addEventListener('change', renderStatusWindow);
    $('#moira_force').addEventListener('change', e => {
        const ctx = getContext(); if (!ctx.chatMetadata) return;
        const v = e.target.value;
        if (v === 'auto') delete ctx.chatMetadata.moira_force; else ctx.chatMetadata.moira_force = v === 'on';
        if (typeof ctx.saveMetadataDebounced === 'function') ctx.saveMetadataDebounced(); else ctx.saveMetadata?.();
        if (!isActive()) clearPrompts();
        renderPanel();
    });
    $('#moira_apply').addEventListener('click', applyPatchFromPanel);
    $('#moira_fill').addEventListener('click', () => {
        const s = currentState(); const pick = {};
        for (const k of ['route', 'gen', 'day', 'floor', 'maxFloor', 'place', 'cls', 'skills', 'cond', 'rank', 'party', 'firstParty', 'here', 'bond', 'bondNote', 'romance', 'seals', 'memory', 'clues', 'events', 'godMet', 'godSure']) pick[k] = s[k];
        $('#moira_patch').value = JSON.stringify(pick, null, 1);
    });
    $('#moira_unpatch').addEventListener('click', () => {
        const ctx = getContext(); const chat = ctx.chat || [];
        for (let i = chat.length - 1; i >= 0; i--) if (chat[i].extra?.moira_patch) { delete chat[i].extra.moira_patch; ctx.saveChat?.(); toastr?.success?.('마지막 고침을 취소했어요'); break; }
        renderPanel();
    });
}

function applyPatchFromPanel() {
    let obj;
    try { obj = JSON.parse(document.querySelector('#moira_patch').value || '{}'); } catch (e) { toastr?.error?.('JSON 형식이 맞지 않아요: ' + e.message); return; }
    const ctx = getContext(); const chat = ctx.chat;
    if (!chat?.length) { toastr?.warning?.('채팅이 비어 있어요'); return; }
    const m = chat[chat.length - 1];
    m.extra = m.extra || {};
    m.extra.moira_patch = Object.assign({}, m.extra.moira_patch || {}, obj);
    ctx.saveChat?.();
    toastr?.success?.('상태를 고쳤어요');
    renderPanel(); renderStatusWindow();
}

function renderPanel() {
    const view = document.querySelector('#moira_view'), status = document.querySelector('#moira_status');
    if (!view || !status || !D) return;
    const ctx = getContext();
    const force = document.querySelector('#moira_force');
    if (force) force.value = ctx.chatMetadata?.moira_force === true ? 'on' : ctx.chatMetadata?.moira_force === false ? 'off' : 'auto';
    const why = activeReason();
    status.innerHTML = why
        ? `<span class="ms-dot on"></span><span>작동 중</span><small>${esc(why)}</small>`
        : `<span class="ms-dot"></span><span>쉬는 중</span><small>${S1get().enabled ? '모이라 스칼라 채팅이 아니에요' : '확장이 꺼져 있어요'}</small>`;
    if (!why) { view.innerHTML = '<div class="ms-empty">모이라 스칼라 봇카드로 채팅을 열면 탑의 상태가 여기에 떠요.</div>'; return; }

    const s = currentState();
    const noiMask = !s.seals.includes('noi') && !s.godMet.includes('niko');
    const ko = id => id === 'niko' && noiMask ? '노이' : NPC[id] ? NPC[id].ko : id;
    const f = FLOOR[s.floor];
    const fname = f ? f.name.replace(/\s*\(([^)]*)\).*$/, '').trim() : '';
    const fko = f ? (/\(([^)]*)\)/.exec(f.name) || [])[1] || '' : '';
    const chip = (id, extra = '') => `<span class="ms-chip${extra}">${esc(ko(id))}</span>`;
    const bonds = Object.entries(s.bond).filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]);

    view.innerHTML = `
<div class="ms-hero">
 <div class="ms-floor"><b>${s.floor}</b><span>F</span></div>
 <div class="ms-hero-txt">
  <div class="ms-fname">${esc(fko || fname)}</div>
  <div class="ms-sub">${esc(s.place || (f ? fname : ''))}</div>
  <div class="ms-sub">모이라력 ${s.year + Math.floor((s.day - 1) / YEAR_DAYS)}년 · ${s.day}일째 · 최고 ${s.maxFloor}층</div>
 </div>
</div>
<div class="ms-grid">
 <div class="ms-cell"><span class="ms-lab">시작 유형</span><b>${esc(ROUTE_KO[s.route] || s.route)}${s.route !== 'fruit' ? ' · ' + s.gen + '기' : ''}</b></div>
 <div class="ms-cell"><span class="ms-lab">차수</span><b>${tierFor(s)}차</b>${s.cls ? `<small>${esc(s.cls)}</small>` : ''}</div>
 <div class="ms-cell"><span class="ms-lab">랭킹</span><b>${s.rank ? s.rank + '위' : '순위 밖'}</b>${s.rankManual ? '<small>직접 고침</small>' : ''}</div>
 <div class="ms-cell"><span class="ms-lab">몸 상태</span><b>${esc(s.cond || '이상 없음')}</b></div>
</div>
<div class="ms-row"><span class="ms-lab">파티</span><div class="ms-chips">${s.party.map(id => chip(id, s.firstParty.includes(id) ? ' first' : '')).join('') || '<em>없음</em>'}</div></div>
${s.firstParty.length ? `<div class="ms-row"><span class="ms-lab">첫 파티</span><div class="ms-chips">${s.firstParty.map(id => chip(id, ' ghost')).join('')}</div></div>` : ''}
<div class="ms-row"><span class="ms-lab">장면</span><div class="ms-chips">${s.here.filter(id => !s.party.includes(id)).map(id => chip(id, ' ghost')).join('') || '<em>파티뿐</em>'}</div></div>
<div class="ms-truth">
 <div><span class="ms-lab">탑의 진실</span><span class="ms-pips">${pips(s.truth, 4, 'ms-dia')}</span></div>
 ${s.route === 'reborn' ? `<div><span class="ms-lab">기억</span><span class="ms-pips">${pips(s.memory, 3, 'ms-star')}</span><small>${MEMORY_NAME[s.memory]}</small></div>` : ''}
 <div><span class="ms-lab">봉인 해금</span><b>${s.seals.filter(x => !x.startsWith('npc-')).length}</b><small>· 인물 비밀 ${s.seals.filter(x => x.startsWith('npc-')).length} · 단서 ${s.clues.length}</small></div>
</div>
${bonds.length ? `<details class="ms-sec ms-inner"><summary>관계 ${bonds.length}명</summary><ul class="ms-bonds">${bonds.map(([id, v]) => `
 <li><div class="ms-bond-head"><b>${esc(ko(id))}</b><span class="ms-pips">${pips(v, 5, 'ms-bd')}</span><small>${BOND_NAME[v]}</small>${s.romance[id] ? '<span class="ms-love">♥</span>' : ''}</div>
 ${s.bondNote[id] || s.romance[id] ? `<div class="ms-bond-note">${esc(s.bondNote[id] || '')}${s.romance[id] ? `<span class="ms-love-note">♥ ${esc(s.romance[id])}</span>` : ''}</div>` : ''}</li>`).join('')}</ul></details>` : ''}
${s.warnings.length ? `<div class="ms-warn">${s.warnings.map(w => `<div>⚠ ${esc(w)}</div>`).join('')}</div>` : ''}
${lastBuild ? `<div class="ms-last">마지막 주입 ${lastBuild.at} · 약 ${lastBuild.inj.meta.tokens.toLocaleString()} 토큰 · ${lastBuild.inj.meta.npcs.map(x => esc(ko(x.replace(/\+.*|\(.*/, '')))).join(', ') || '인물 없음'}</div>` : ''}`;
    const pre = document.querySelector('#moira_preview');
    if (pre && lastBuild) pre.textContent = ['[STATE]', lastBuild.inj.state, '', '[SCENE]', lastBuild.inj.scene, '', '[PROTOCOL]', lastBuild.inj.protocol].join('\n');
}

// ───────────────────────── 상태창 (탑의 시스템 창)
// AI가 쓰지 않고 확장이 그린다 → 토큰 0. 마지막 AI 메시지 아래에만 하나 붙는다.
const SW_TABS = [['party', '파티'], ['bond', '관계'], ['skill', '스킬'], ['memo', '기억']];
let swTab = 'party';
const GOD_TITLE = { vartan: '성벽', alric: '진홍', ceres: '유성', aster: '기록', niko: '그림자', valerian: '서약' };
const ICON = {
    pin: '<svg viewBox="0 0 16 16"><path d="M8 1.5a4.5 4.5 0 0 0-4.5 4.5c0 3.4 4.5 8.5 4.5 8.5s4.5-5.1 4.5-8.5A4.5 4.5 0 0 0 8 1.5Zm0 6.2a1.7 1.7 0 1 1 0-3.4 1.7 1.7 0 0 1 0 3.4Z"/></svg>',
    sun: '<svg viewBox="0 0 16 16"><path d="M8 4.2a3.8 3.8 0 1 0 0 7.6 3.8 3.8 0 0 0 0-7.6ZM7.4.8h1.2v2H7.4zm0 12.4h1.2v2H7.4zM.8 7.4h2v1.2h-2zm12.4 0h2v1.2h-2z"/></svg>',
    pulse: '<svg viewBox="0 0 16 16"><path d="M1 8.6h3.1l1.5-3.4 2.6 6.6 1.8-4.2.9 1h4.1v1.2h-4.6l-.3-.4-2 4.6-2.6-6.6-.9 2.4H1z"/></svg>',
    star: '<svg viewBox="0 0 16 16"><path d="M8 .8l1.6 5.6L15.2 8l-5.6 1.6L8 15.2 6.4 9.6.8 8l5.6-1.6z"/></svg>',
};

function ringSvg(S, size, uid) {
    const C = 60, out = [];
    for (let i = 0; i < 100; i++) {
        const a = (-90 + i * 3.6 + 1.8) * Math.PI / 180;
        const n = i + 1, major = n % 10 === 0;
        const r0 = major ? 41.5 : 44.5, r1 = 48.5;
        const lit = n <= S.maxFloor, cur = n === S.floor, sealed = n > 60 && !S.seals.includes('limen');
        const col = cur ? '#fff6dc' : lit ? (major ? '#f0d391' : '#c7a45e') : sealed ? '#24283f' : '#3a3f60';
        out.push(`<line x1="${(C + r0 * Math.cos(a)).toFixed(2)}" y1="${(C + r0 * Math.sin(a)).toFixed(2)}" x2="${(C + r1 * Math.cos(a)).toFixed(2)}" y2="${(C + r1 * Math.sin(a)).toFixed(2)}" stroke="${col}" stroke-width="${cur ? 2.4 : major ? 1.6 : 1}" stroke-linecap="round"/>`);
    }
    // 현재 층 바깥 표식
    const ca = (-90 + (S.floor - 1) * 3.6 + 1.8) * Math.PI / 180;
    const mx = C + 54 * Math.cos(ca), my = C + 54 * Math.sin(ca);
    const marker = `<circle cx="${mx.toFixed(2)}" cy="${my.toFixed(2)}" r="2.2" fill="#fff6dc"/><circle cx="${mx.toFixed(2)}" cy="${my.toFixed(2)}" r="4.4" fill="none" stroke="#f0d391" stroke-opacity=".45" stroke-width=".8"/>`;
    // 일곱 갈래 문장 (일곱 번째 가지만 흐림)
    const sig = [];
    for (let k = 0; k < 7; k++) {
        const a = (-90 + k * 360 / 7) * Math.PI / 180;
        const col = k === 6 ? (S.route === 'reborn' && S.memory >= 3 ? '#efb6a2' : '#3a3f5e') : '#a48d5c';
        sig.push(`<line x1="60" y1="60" x2="${(60 + 26 * Math.cos(a)).toFixed(2)}" y2="${(60 + 26 * Math.sin(a)).toFixed(2)}" stroke="${col}" stroke-width=".8"/><circle cx="${(60 + 26 * Math.cos(a)).toFixed(2)}" cy="${(60 + 26 * Math.sin(a)).toFixed(2)}" r="1.1" fill="${col}"/>`);
    }
    const g = 'msg' + uid;
    return `<svg viewBox="0 0 120 120" width="${size}" height="${size}" aria-hidden="true">
<defs><radialGradient id="${g}" cx="50%" cy="35%" r="75%"><stop offset="0" stop-color="#2a3256"/><stop offset=".7" stop-color="#121731"/><stop offset="1" stop-color="#0b0e1d"/></radialGradient></defs>
<circle cx="60" cy="60" r="57" fill="none" stroke="#2b3150" stroke-width=".6"/>
<circle cx="60" cy="60" r="57" fill="none" stroke="#dcc07f" stroke-opacity=".35" stroke-width=".6" pathLength="100" stroke-dasharray="${S.maxFloor} 100" transform="rotate(-90 60 60)"/>
<circle cx="60" cy="60" r="38" fill="url(#${g})" stroke="#3d4366" stroke-width=".6"/>
<circle cx="60" cy="60" r="34.5" fill="none" stroke="#dcc07f" stroke-opacity=".18" stroke-width=".5" stroke-dasharray="1 2.2"/>
${size >= 60 ? `<g opacity=".22">${sig.join('')}</g>` : ''}
${out.join('')}${size >= 60 ? marker : ''}</svg>`;
}

function avatarHtml(id, label, masked) {
    const base = (S1get().imageBase || '').replace(/\/?$/, '/');
    const ini = esc((label || '?').trim().charAt(0));
    if (!base || masked) return `<span class="msw-av"><span class="msw-av-i">${ini}</span></span>`;
    return `<span class="msw-av"><img src="${esc(base)}images/characters/${esc(id)}-profile.webp" alt="" loading="lazy" onerror="this.remove()"><span class="msw-av-i">${ini}</span></span>`;
}

function swHtml(S) {
    const ctx = getContext();
    const me = ctx.name1 || '등탑자';
    const f = FLOOR[S.floor];
    const fko = f ? ((/\(([^)]*)\)/.exec(f.name) || [])[1] || f.name) : '';
    const fen = f ? f.name.replace(/\s*\(.*$/, '') : '';
    const tier = tierFor(S);
    const noiMask = !S.seals.includes('noi') && !S.godMet.includes('niko');
    const masked = id => id === 'niko' && noiMask;
    const ko = id => masked(id) ? '노이' : NPC[id] ? NPC[id].ko : id;
    const yr = S.year + Math.floor((S.day - 1) / YEAR_DAYS);
    const open = !!S1get().swOpen;
    const uid = Math.random().toString(36).slice(2, 7);
    const pips = (v, max = 5) => `<span class="msw-pips">${Array.from({ length: max }, (_, i) => `<i${i < v ? ' class="on"' : ''}></i>`).join('')}</span>`;
    const love = id => S.romance[id] && NPC[id] && !isMinor(NPC[id], S);
    const routeTxt = S.route === 'fruit' ? '과실자' : `${S.gen}기 문객`;
    const routeTag = S.route === 'newcomer' ? '신입' : S.route === 'free' ? '' : S.route === 'reborn' ? '' : '';
    const base = ['이동', '인벤토리', '시스템'];
    const skills = S.skills.length ? S.skills : base;
    const hereOnly = S.here.filter(id => !S.party.includes(id));
    const bonds = Object.entries(S.bond).filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]);
    const tabs = SW_TABS.filter(([k]) => k !== 'memo' || S.route === 'reborn');
    if (!tabs.find(([k]) => k === swTab)) swTab = 'party';

    const member = id => `
<div class="msw-member${S.firstParty.includes(id) ? ' first' : ''}" style="--bond:${(S.bond[id] || 0) / 5}">
 ${avatarHtml(id, ko(id), masked(id))}
 <div class="msw-member-t"><b>${esc(ko(id))}</b><span>${pips(S.bond[id] || 0)}<small>${BOND_NAME[S.bond[id] || 0]}</small>${love(id) ? '<em class="msw-heart">♥</em>' : ''}</span></div>
 ${S.firstParty.includes(id) ? `<span class="msw-badge">${ICON.star}첫 파티</span>` : ''}
</div>`;
    const panes = {
        party: (S.party.length ? `<div class="msw-members">${S.party.map(member).join('')}</div>` : '<div class="msw-empty">아직 함께 오르는 사람이 없어요.</div>')
            + (hereOnly.length ? `<div class="msw-here"><span>곁에 있는 사람</span><div>${hereOnly.map(id => `<i>${esc(ko(id))}</i>`).join('')}</div></div>` : ''),
        bond: bonds.length ? `<div class="msw-bonds">${bonds.map(([id, v]) => `
<div class="msw-bond">
 ${avatarHtml(id, ko(id), masked(id))}
 <div class="msw-bond-t">
  <div class="msw-bond-h"><b>${esc(ko(id))}</b><small>${BOND_NAME[v]}</small>${love(id) ? '<em class="msw-heart">♥</em>' : ''}</div>
  <div class="msw-bar5"><i style="width:${v * 20}%"></i></div>
  ${S.bondNote[id] ? `<p>${esc(S.bondNote[id])}</p>` : ''}${love(id) ? `<p class="msw-love">♥ ${esc(S.romance[id])}</p>` : ''}
 </div>
</div>`).join('')}</div>` : '<div class="msw-empty">아직 아는 사람이 없어요.</div>',
        skill: `<div class="msw-skills">${skills.map(s => `<span class="msw-skill${base.includes(s) ? ' base' : ''}">${base.includes(s) ? '' : ICON.star}${esc(s)}</span>`).join('')}</div><div class="msw-note">기본 스킬 셋은 모든 등탑자에게 주어져요.</div>`,
        memo: `<div class="msw-memory">${Array.from({ length: 3 }, (_, i) => `<i${i < S.memory ? ' class="on"' : ''}>${ICON.star}</i>`).join('')}<b>${MEMORY_NAME[S.memory]}</b></div><div class="msw-note">${['손이 먼저 기억하는 것들이 있다.', '이름 없는 조각들이 스친다.', '여섯의 얼굴 곁에 서 있던 감각.', '이름을 되찾았다.'][S.memory]}</div>`,
    };
    const zero = D.gods.map(g => `<i title="${GOD_TITLE[g]}의 신"><b></b><small>${GOD_TITLE[g]}</small></i>`).join('')
        + (S.route === 'reborn' ? '<i class="gone" title=""><b></b><small>　</small></i>' : '<i class="gray" title=""><b></b><small>　</small></i>');

    return `
<div class="msw${open ? ' open' : ''}" data-moira-sw>
 <button class="msw-bar" type="button" data-msw-toggle>
  <span class="msw-mini">${ringSvg(S, 34, uid + 'a')}<b>${S.floor}</b></span>
  <span class="msw-bar-txt"><b><span>${S.floor}F</span>${esc(fko)}</b><small>${yr}년 · ${S.day}일째<i></i>${S.party.length ? '파티 ' + S.party.length : '혼자'}${S.cond ? '<i></i>' + esc(S.cond) : ''}</small></span>
  <span class="msw-caret"><svg viewBox="0 0 12 12"><path d="M2.5 4.5 6 8l3.5-3.5" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg></span>
 </button>
 <div class="msw-body">
  <span class="msw-corner tl"></span><span class="msw-corner tr"></span><span class="msw-corner bl"></span><span class="msw-corner br"></span>
  <div class="msw-head"><i></i><span>${ICON.star}SYSTEM</span><i></i></div>
  <div class="msw-hero">
   <div class="msw-ring">${ringSvg(S, 140, uid + 'b')}<div class="msw-ring-c"><small>FLOOR</small><b>${S.floor}</b><span>${esc(fen)}</span></div></div>
   <div class="msw-id">
    <div class="msw-route">${esc(routeTxt)}${routeTag ? ` <em>${routeTag}</em>` : ''}</div>
    <div class="msw-name">${esc(me)}</div>
    <div class="msw-cls"><span>CLASS</span><b>${esc(S.cls || '미정')}</b></div>
    <div class="msw-tier"><div><span>TIER</span><b>${tier}</b><small>/ 10</small></div><p>${Array.from({ length: 10 }, (_, i) => `<i${i < tier ? ' class="on"' : ''}></i>`).join('')}</p></div>
    <div class="msw-stats"><div><span>RANK</span><b>${S.rank ? S.rank : '—'}</b><small>${S.rank ? '위' : '순위 밖'}</small></div><div><span>HIGHEST</span><b>${S.maxFloor}</b><small>층</small></div></div>
   </div>
  </div>
  <div class="msw-info">
   <div>${ICON.pin}<span>위치</span><b>${esc(S.place || (f ? fko + ' · ' + fen : ''))}</b></div>
   <div>${ICON.sun}<span>날짜</span><b>모이라력 ${yr}년 · ${S.day}일째</b></div>
   <div>${ICON.pulse}<span>상태</span><b>${esc(S.cond || '이상 없음')}</b></div>
  </div>
  <div class="msw-tabs">${tabs.map(([k, l]) => `<button type="button" data-msw-tab="${k}" class="${k === swTab ? 'on' : ''}">${l}</button>`).join('')}</div>
  <div class="msw-pane">${panes[swTab]}</div>
  <div class="msw-zero"><span>ZERO</span><div>${zero}</div></div>
 </div>
</div>`;
}

let swTimer = null;
function renderStatusWindow() {
    clearTimeout(swTimer);
    swTimer = setTimeout(() => {
        document.querySelectorAll('[data-moira-sw]').forEach(el => el.remove());
        if (!D || !isActive() || !S1get().statusWindow) return;
        const mes = [...document.querySelectorAll('#chat .mes')].filter(m => m.getAttribute('is_user') !== 'true' && m.getAttribute('is_system') !== 'true');
        const last = mes[mes.length - 1];
        const host = last?.querySelector('.mes_block') || last;
        if (!host) return;
        const S = currentState();
        const anchor = host.querySelector('.mes_text');
        const wrap = document.createElement('div');
        wrap.innerHTML = swHtml(S).trim();
        const el = wrap.firstElementChild;
        if (anchor?.nextSibling) anchor.after(el); else host.appendChild(el);
        el.querySelector('[data-msw-toggle]').addEventListener('click', () => { S1get().swOpen = !S1get().swOpen; saveSettingsDebounced(); renderStatusWindow(); });
        el.querySelectorAll('[data-msw-tab]').forEach(b => b.addEventListener('click', () => { swTab = b.dataset.mswTab; renderStatusWindow(); }));
    }, 60);
}

// ───────────────────────── 시작
jQuery(async () => {
    S();
    try { await loadData(); } catch (e) { console.error('[moira]', e); toastr?.error?.(e.message); }
    const host = document.querySelector('#extensions_settings2') || document.querySelector('#extensions_settings');
    if (host) { host.insertAdjacentHTML('beforeend', panelHtml()); bindPanel(); }
    ensureRegex();
    const rerender = () => { setTimeout(renderPanel, 50); renderStatusWindow(); };
    for (const ev of ['CHAT_CHANGED', 'MESSAGE_RECEIVED', 'MESSAGE_SWIPED', 'MESSAGE_DELETED', 'MESSAGE_EDITED', 'MESSAGE_UPDATED', 'CHARACTER_MESSAGE_RENDERED', 'USER_MESSAGE_RENDERED', 'GENERATION_ENDED', 'GENERATION_STOPPED']) {
        if (event_types[ev]) eventSource.on(event_types[ev], rerender);
    }
    eventSource.on(event_types.CHAT_CHANGED, () => { if (!isActive()) clearPrompts(); });
    renderPanel();
    renderStatusWindow();
});
