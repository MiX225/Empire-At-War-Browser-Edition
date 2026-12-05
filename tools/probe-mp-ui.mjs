// Probe: how a scripted button click by each human player routes in an MP galaxy with 2 or 3 humans.
// usage: node tools/probe-mp-ui.mjs --mod <mod> --campaign <name> [--button b_doc_important01]
//        [--humans Rebel,Empire[,Hutt_Cartels]] [--clicks 0,1,0,1] [--tracebus] [--settle <ticks>]
// --humans lists the human factions, the first one being the host; --clicks is the pid of each click in order;
// --tracebus prints every read and write of the publish and notify slots during the clicks;
// --settle runs that many more ticks after the clicks, printing every planet owner change and the bus traffic
// around it. This is the HOST's machine: a click by another pid is injected as that player's lockstep command.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { openGame } from './megfs.mjs';

const arg = (k, d = null) => {
  const i = process.argv.indexOf(k);
  return i < 0 ? d : process.argv[i + 1];
};
const mod = arg('--mod'),
  campaignName = arg('--campaign', 'Clone_Wars_Large_Era_2_Empire').toUpperCase(),
  button = arg('--button', 'b_doc_important01');

const archive = openGame(fileURLToPath(new URL('../../Star Wars Empire at War', import.meta.url)), mod ? [mod] : []);
globalThis.fetch = async input => {
  const path = String(input);
  if (path.startsWith('file:')) {
    try {
      return new Response(readFileSync(fileURLToPath(path.split('?')[0])));
    } catch {
      return new Response(null, { status: 404 });
    }
  }
  if (path.startsWith('api/find?q=')) {
    const re = new RegExp(decodeURIComponent(path.slice(11)), 'i');
    return new Response(JSON.stringify([...archive.index.keys()].filter(n => re.test(n))));
  }
  const key = archive.resolve(decodeURIComponent(path.replace(/^asset\//, '').split('?')[0])),
    data = key && archive.read(key);
  return new Response(data ? new Uint8Array(data) : null, { status: data ? 200 : 404 });
};

const { db, loadGameData } = await import('../public/js/gamedata.js');
await loadGameData();
const { loadCampaignData, startingGalaxy } = await import('../public/js/game/galaxy.js');
const { GalacticGame } = await import('../public/js/game/galactic.js');
const { GalacticStoryHost } = await import('../public/js/game/galacticstory.js');
const { GalacticAI } = await import('../public/js/game/galacticai.js');
const { GalacticVictory } = await import('../public/js/game/galacticvictory.js');
const { GalacticBattles } = await import('../public/js/game/galacticbattles.js');
const { PendingBattle } = await import('../public/js/game/galacticpending.js');
const { stepVisibility } = await import('../public/js/game/galacticfog.js');
const { runCommand, GTICK, GalacticNet } = await import('../public/js/game/galacticnet.js');
const { seedSim } = await import('../public/js/game/simrandom.js');
const { loadBlackMarket } = await import('../public/js/game/blackmarket.js');

const nothing = new Proxy(function () {}, { get: (t, k) => (k === Symbol.toPrimitive ? () => 0 : k === 'then' ? undefined : nothing), apply: () => nothing });
const data = await loadCampaignData();
await loadBlackMarket().catch(() => null);
const campaign = data.campaigns.get(campaignName);
if (!campaign) throw new Error('no campaign ' + campaignName);
const playable = [...new Set([...campaign.tuples('Starting_Credits'), ...campaign.tuples('Home_Location')].map(t => db.faction(t[0])?.name).filter(f => f && db.faction(f).bool('Is_Playable')))];
const wanted = (arg('--humans') || 'Empire,Rebel').split(',').map(s => s.trim()).filter(Boolean);
const sides = [...wanted.filter(f => playable.includes(f)), ...playable.filter(f => !wanted.includes(f))];

// the real lobby layout: the host's slot carries peer 0, each client its own peer id. This probe IS the host's
// machine: its lockstep knows only the host as a live peer, and a client order is injected under the client's pid
const players = sides.map((faction, i) =>
  i < wanted.length ? { human: true, peer: i, name: 'P' + i, faction, color: '#fff' } : { human: false, faction, difficulty: 'hard', color: '#fff' }
);
const setup = {
  mode: 'galactic', type: 'campaign', campaign: campaign.name, seed: 4242, singlePlayerCampaign: true,
  options: { credits: 10000, tech: 1, maxTech: 5, autoResolve: false, randomEvents: false },
  players,
  net: { session: { id: 0, on: () => () => {}, send() {}, broadcast() {} }, me: 0 }
};
const game = Object.create(GalacticGame.prototype);
Object.assign(game, {
  setup, progress() {}, audio: nothing, galacticLog: nothing, fleetViews: new Map(), listeners: [], holds: new Map(), speed: 1, paused: false, over: false,
  shown: [], showStoryDialog(r) { this.shown.push(r); }
});
const proto = GalacticGame.prototype;
for (const k of ['fleetView', 'syncFleetViews', 'message', 'refreshLanguage', 'fit', 'showMessage', 'attachParticle']) {
  const d = Object.getOwnPropertyDescriptor(proto, k);
  if (d && typeof d.value === 'function') game[k] = () => {};
}
for (const k of ['ui', 'overview', 'radar', 'planetInfo']) {
  let d = null;
  for (let o = proto; o && !d; o = Object.getPrototypeOf(o)) d = Object.getOwnPropertyDescriptor(o, k);
  if (!d || 'value' in d) game[k] = nothing;
}
// a bare script UI: every button exists and is enabled, none is one of the galaxy screen's own controls, so a
// carried-out click always reaches the story (scriptUI.click: forced press -> clickGUI) as it does in the game
game.scriptUI = {
  comps: new Map(), states: new Map(), nativeControls: new Map(), controls: new Map(), modal: null,
  state(name) {
    if (!this.states.has(name)) this.states.set(name, { visible: true, enabled: true, selected: false });
    return this.states.get(name);
  },
  comp(name) {
    if (!this.comps.has(name)) this.comps.set(name, { val: () => '' });
    return this.comps.get(name);
  },
  apply() {}, visibility() {}, enable() {}, text() {},
  elsewhere() {
    return !!game.net && game.uiPid !== undefined && game.uiPid !== game.localPid;
  },
  click(name) {
    const key = String(name).toUpperCase();
    this.state(key);
    this.comp(key);
    if (game.uiPid !== undefined && game.sameSide?.(game.uiPid) === false) {
      game.story?.clickGUI(key);
      return true;
    }
    game.story?.clickGUI(key);
    return true;
  }
};
game.data = data;
seedSim(setup.seed >>> 0);
const g = (game.galaxy = startingGalaxy(data, campaign));
game.multiplayerGalaxy(g);
g.budgetCreditChange = (owner, amount) => game.ai?.creditChange?.(owner, amount);
g.storyEntry = (fleet, planet) => !!game.story?.entryAllowed?.(fleet, planet);
g.onBounce = (fleet, to) => game.story?.fleetBounced?.(fleet, g.planets[to]);
g.onDepart = () => {};
game.victory = new GalacticVictory(game);
game.me = game.localFaction;
stepVisibility(g, game.me);
console.log('[probe] creating story host...');
game.story = await GalacticStoryHost.create(game, { warm: false });
console.log('[probe] story host created; instances:', game.story.instances.length);
game.ai = await GalacticAI.create(game);
if (game.story?.unwarmed) {
  game.story.unwarmed = false;
  await game.story.warm();
}
console.log('[probe] story warmed; copies:', game.story.instances.filter(i => i.side).length);
game.battles = new GalacticBattles(game);
game.pendingBattle = new PendingBattle(game);
game.net = new GalacticNet(game, setup.net);
for (let i = 1; i < wanted.length; i++) game.net.lock.loaded.add(i); // a client would say 'loaded' over the wire; here it is simply already in
await game.net.lock.ready();
const L = game.net.lock;
console.log('[probe] lockstep ready; hostPlayer =', L.hostPlayer, '| playerOf:', [...L.playerOf].map(([p, i]) => `${p}→${i}`).join(' '));

const key = s => String(s || '').toUpperCase();
const story = game.story;
const vm = story.vm;
const humans = players.filter(p => p.human).map(p => p.faction);
console.log('humans:', humans.join(' / '), '| host localFaction:', game.localFaction, '| localPid:', game.localPid);
console.log('story sides (copies):', story.instances.filter(i => i.side).map(i => `${i.name}::${i.side}`).join(', ') || '(none)');

const findEvent = name => {
  for (const plot of story.plots.values()) {
    const e = plot.events.get(key(name));
    if (e) return { plot, e };
  }
  return null;
};
const flagName = { b_doc_important01: 'GOVERNMENT_DISPLAY_CLICKED', b_doc_important02: 'RESOURCE_DISPLAY_CLICKED', b_space_filter01: 'SELECT_NON_CAPITAL', b_space_filter02: 'SELECT_CAPITAL' }[button];
const evName = { b_doc_important01: 'Government_Display_Clicked', b_doc_important02: 'Resource_Display_Clicked', b_space_filter01: 'Filter_Non_Capital', b_space_filter02: 'Filter_Capitals' }[button];
const found = flagName && findEvent(evName);
if (found) {
  console.log(`\n[init] event ${evName} @ ${found.plot.name}: shared Reward_Param2 = "${found.e.rewards[1]}"`);
  for (const c of found.plot.instance?.copies || []) {
    const o = c.overrides?.get(key(found.plot.name) + '|' + key(found.e.name));
    console.log(`[init]   overlay ${c.side}: Reward_Param2 = "${o?.rewards[1] ?? '(no overlay)'}"`);
  }
} else console.log(`\n(init) event ${evName} not found in any plot`);

const flagsOf = () => Object.fromEntries([...story.aiFlags].map(([f, s]) => [f, [...s].map(x => x.split('|')[0]).join(',')]));
const found0 = flagName && findEvent(evName);
// trace rewards of the clicked event: which params end up applied
const origReward = story.reward;
story.reward = function (e) {
  if (found0 && key(e.name) === key(found0.e.name)) {
    const before = e.rewards[1];
    const r = origReward.call(this, e);
    console.log(`    [reward] ${e.name}: shared p1="${before}" -> after: aiFlags=${JSON.stringify(flagsOf())}`);
    return r;
  }
  return origReward.call(this, e);
};
// trace government story events with the firing instance
const origSignal = story.signal;
story.signal = function (type, value) {
  if (type === 'STORY_AI_NOTIFICATION' && /GOVERNMENT/.test(String(value)))
    console.log(`    [story] ${value} from ${this.current?.name || '-'}${this.current?.side ? '::' + this.current.side : ''} (sideContext=${this.sideContext || '-'})`);
  return origSignal.call(this, type, value);
};
// trace the dialogs a firing opens: the story event really fired (the [story] line is printed before fire())
const origOpen = story.openDialog;
story.openDialog = function (request, owner) {
  if (/Government/i.test(request.name || ''))
    console.log(`    [goal] ${request.name} #${request.id} for ${owner} (sideContext=${this.sideContext || '-'})`);
  return origOpen.call(this, request, owner);
};
// trace crossplot transport writes (publish/notify only; subscribe noise filtered): a slot holds a queue of
// {v, from} entries, `from` being the bus that published (a side copy's bus is "<script>::<side>"). A side
// copy's publish is routed straight to its own world's slots (busPublish), so it is traced there.
const origSet = story.values.set.bind(story.values);
const slotText = v => (Array.isArray(v) ? v.map(x => x?.v ?? x).join('|') : String(v));
story.values.set = (k, v) => {
  if (String(k).startsWith('busid:') && /(UPDATE_GOVERNMENT|INCREASE_FAVOUR)/.test(slotText(v)) && !String(k).endsWith(':subscribe')) {
    const froms = Array.isArray(v) ? [...new Set(v.map(x => x?.from ?? '?'))].join(',') : '?';
    console.log(`    [bus] ${k} <- [${froms}] written by ${story.current?.name || '-'}${story.current?.side ? '::' + story.current.side : ''}`);
  }
  return origSet(k, v);
};
const origBusPublish = story.busPublish?.bind(story);
if (origBusPublish)
  story.busPublish = (world, v, writer) => {
    const event = /event_name\s*=\s*"([^"]*)"/.exec(String(v))?.[1];
    if (/(UPDATE_GOVERNMENT|INCREASE_FAVOUR)/.test(event || ''))
      console.log(`    [bus] ${event} published by ${writer} (world ${world || 'host'})`);
    return origBusPublish(world, v, writer);
  };
// the engine's own planet-owner notes: who handed which planet to whom, from which world
const origNote = story.note.bind(story);
story.note = (faction, text) => {
  console.log(`    [note] ${story.current ? (story.current.side ? `[${story.current.side}] ` : '') + story.current.name : 'the game'}: ${text}`);
  return origNote(faction, text);
};
// trace the engine's own Check_Story_Flag: exact faction key, flag id, and result
const origHook = vm.callHook;
vm.callHook = (name, obj, args, f) => {
  if (name === 'Check_Story_Flag' && clicking && String(args?.[1] || '').toUpperCase().includes('GOVERNMENT')) {
    const r = origHook ? origHook(name, obj, args, f) : f(...args);
    const id = key(args?.[1] || '') + '|' + key(args?.[2]?.__planet?.name || args?.[2]?.__object?.type.name);
    const have = story.aiFlags.get(key(args?.[0]?.__faction));
    console.log(`    [csf] ${args?.[0]?.__faction} id="${id}" stored=${JSON.stringify(have ? [...have] : null)} -> ${r}`);
    return r;
  }
  return origHook ? origHook(name, obj, args, f) : f(...args);
};
// wrap each galactic instance's ActiveMod.update INSIDE its own env (vm.load targets the env table):
// captured Lua errors + a call counter tell whether the main instance's plugin cycle runs at all
for (const inst of story.instances.filter(i => /GCPlayerAgnosticProgressive/.test(i.name))) {
  const before = story.current;
  story.current = inst;
  try {
    const runErr = vm.run(
      `if not ActiveMod or not ActiveMod.update then return end
        __orig_update = ActiveMod.update
        __update_calls = 0
        __update_errs = {}
        __csf_calls = 0
        __host_check_story_flag = Check_Story_Flag
        __csf_last = "?"
        Check_Story_Flag = function(player, name, target, clear)
            __csf_calls = __csf_calls + 1
            local r = __host_check_story_flag(player, name, target, clear)
            if tostring(name) == "GOVERNMENT_DISPLAY_CLICKED" then
                __csf_last = tostring(player and player.Get_Faction_Name and player.Get_Faction_Name() or "?") .. " -> " .. tostring(r)
            end
            return r
        end
        function ActiveMod.update(self)
            __update_calls = __update_calls + 1
            local ok, err = pcall(__orig_update, self)
            if not ok then
                __update_errs[#__update_errs+1] = tostring(err)
                if #__update_errs > 3 then __update_errs = { table.concat(__update_errs, " || ") } end
            end
            return ok
        end
        function __update_report()
            local head = "calls=" .. tostring(__update_calls) .. " errs=" .. tostring(#__update_errs) .. " csf=" .. tostring(__csf_calls) .. " gov_last=" .. __csf_last
            if #__update_errs > 0 then head = head .. " first=" .. __update_errs[1] end
            return head
        end`,
      'trap',
      inst.env
    );
    console.log(`[probe] ${inst.name}${inst.side ? '::' + inst.side : ''} update trap: ${runErr || 'installed'}`);
  } catch (e) {
    console.log(`[probe] ${inst.name}${inst.side ? '::' + inst.side : ''} trap failed: ${e.message}`);
  } finally {
    story.current = before;
  }
}
const probeSubscribers = () => {
  const gs = story.instances.find(i => i.scoring),
    before = story.current;
  story.current = gs;
  try {
    let seen = null;
    vm.global('___probe', list => (seen = list));
    vm.global('crossplot', vm.read(gs.env, 'crossplot'));
    vm.exec(
      `local b = crossplot and crossplot.__instance; if not b then ___probe("no main bus") return end
        local s = b.subscribers and b.subscribers["UPDATE_GOVERNMENT"]; if not s then ___probe("no subscribers list") return end
        local out = {}; for i, n in pairs(s) do out[#out+1] = tostring(n) end; ___probe(table.concat(out, " | "))`,
      'probe'
    );
    console.log('[probe] main bus UPDATE_GOVERNMENT subscribers:', seen);
  } catch (e) {
    console.log('[probe] subscriber probe failed:', e.message);
  } finally {
    story.current = before;
  }
};

let step = 0;
let clicking = false;
// --tracebus: every bus-slot read and write with its reader / writer and result (the hand-off protocol itself)
if (process.argv.includes('--tracebus')) {
  const gv = story.gv,
    who = () => `${story.current?.name || '-'}${story.current?.side ? '::' + story.current.side : ''}`;
  for (const m of ['Get', 'Set']) {
    const orig = gv[m];
    gv[m] = (...args) => {
      const r = orig(...args);
      const k = String(args[0]);
      if (/:(notify|publish)$/.test(k) && clicking)
        console.log(`      [slot] ${m} ${k}${m === 'Set' ? ' <- ' + String(args[1]).slice(0, 60) : ' -> ' + String(r ?? 'nil').slice(0, 60)} ${m === 'Set' && r === undefined ? '' : ''}by ${who()}`);
      return r;
    };
  }
}
const tick = async n => {
  for (let i = 0; i < n; i++) {
    for (const p of L.peers) L.ackOf.set(p, L.issued); // the client acks every turn over the wire; here it has acked all
    let spin = 0;
    while (!L.step()) {
      if (++spin > 2000) throw new Error('lockstep stuck at step ' + step + ': ' + L.blocked + ' (started=' + L.started + ', issued=' + L.issued + ')');
      await new Promise(r => setImmediate(r));
    }
    game.netStep(GTICK * game.speed);
    L.stepped();
    step++;
  }
};
await tick(300); // let the mods' init settle (plugins register, crossplot boots)
console.log('[after 10s] aiFlags:', JSON.stringify(flagsOf()));
probeSubscribers();

for (const pid of (arg("--clicks") || "0,1").split(",").map(s => +s)) {
  const who = pid === game.localPid ? `HOST(pid${pid})` : `CLIENT(pid${pid})`;
  console.log(`\n=== ${who} clicks ${button} (step ${step}) ===`);
  game.shown.length = 0;
  clicking = true;
  if (pid === game.localPid) game.order({ c: 'ui', name: button });
  else {
    game.actingPid = pid;
    runCommand(game, humans[pid], { c: 'ui', name: button });
    game.actingPid = undefined;
  }
  await tick(6);
  const at = findEvent(evName);
  console.log(`  storyLocal=${game.storyLocal()} | partner(${pid})=${game.storyPartner(pid)} | event completed=${at?.e.completed}`);
  if (found) console.log(`  shared Reward_Param2 now "${found.e.rewards[1]}"`);
  await tick(150); // give the story_flag plugin a service tick
  clicking = false;
  console.log(`  aiFlags: ${JSON.stringify(flagsOf())}`);
  console.log(`  dialogs shown on this machine: ${game.shown.length ? game.shown.map(r => r.name + '→' + r.audience).join(', ') : '(none)'}`);
  console.log(`  holds: ${game.holds?.size || 0}`);
  // the government page's goal, per world: the campaign's close timer takes the page's goal back one second
  // after it was shown -- it must take back only the world's own goal
  const docGoals = story.storyGoals.filter(g => /Government_Doc_Tag/i.test(g.tag || ''));
  console.log(`  government page goals: ${docGoals.map(g => `#${g.id}→${g.audience}`).join(', ') || '(none)'}`);
}

// --settle <ticks>: run on and watch the planets. Whose owner changes hands without anyone clicking, and what
// the message buses did around it: a subfaction's own missions raise its favour (INCREASE_FAVOUR), and at the
// maximum the mod integrates its planets one by one (GovernmentFavour:Absorb_Planet -> Change_Owner).
const settle = +(arg('--settle') || 0);
if (settle > 0) {
  const owners = g.planets.map(p => String(p.owner || ''));
  console.log(`\n=== settling for ${settle} ticks (watching ${g.planets.length} planets) ===`);
  let flips = 0;
  for (let i = 0; i < settle; i++) {
    await tick(1);
    for (let pi = 0; pi < g.planets.length; pi++) {
      const now = String(g.planets[pi].owner || '');
      if (now !== owners[pi]) {
        flips++;
        console.log(`    [annex] step ${step}: ${g.planets[pi].name} ${owners[pi] || '(-)'} -> ${now || '(-)'}`);
        owners[pi] = now;
      }
    }
  }
  console.log(`[settle] ${flips} owner change(s) in ${settle} ticks`);
}

// the update-cycle trap results: call counts + captured errors for each galactic instance
for (const inst of story.instances.filter(i => /GCPlayerAgnosticProgressive/.test(i.name))) {
  try {
    const r = vm.call(inst.env, '__update_report');
    console.log(`[probe] ${inst.name}${inst.side ? '::' + inst.side : ''} ActiveMod.update: ${JSON.stringify(r)}`);
  } catch (e) {
    console.log(`[probe] ${inst.name}${inst.side ? '::' + inst.side : ''} report failed: ${e.message}`);
  }
}
console.log('\n[probe] story errors:', JSON.stringify([...story.errors].map(([k, v]) => k + ': ' + String(v).slice(0, 160)), null, 1));

// The story window's list: a popup the window is still showing stays listed after the campaign took its goal
// back, and only the goals of this machine's own player are listed at all. refreshSummary and taggedGoals are
// driven on bare objects, once per machine (the host's, then the client's).
{
  const { GalacticStoryDialog } = await import('../public/js/game/galacticstorydialog.js');
  const goal = (id, audience, tag = 'Government_Doc_Tag') => ({ id, audience, tag, name: 'Dialog_Government_Display', chapter: 0, entries: [], completed: false, read: false, popup: true }),
    // one government page and one mission per human player
    page = humans.map((faction, i) => goal(1 + i, faction)),
    mission = humans.map((faction, i) => goal(10 + i, faction, 'Other_Tag')),
    wasSide = story.sideContext,
    wasNet = game.setup.net;
  let allOk = true;
  const check = (label, got, want) => {
    const ok = JSON.stringify(got) === JSON.stringify(want);
    allOk &&= ok;
    console.log(`[dialog] ${label}: got=${JSON.stringify(got)} ${ok ? 'OK' : 'MISMATCH, expected ' + JSON.stringify(want)}`);
  };
  for (const [i, localFaction] of humans.entries()) {
    const popup = page[i];
    story.storyGoals = [...page.filter((_, j) => j !== i), mission[i]]; // this machine's page goal is already taken back
    const before = game.localFaction;
    game.localFaction = localFaction;
    const win = {
      open: true, summary: true, summaryTab: false, summarySelected: null, summaryRowsOrder: [], refreshGeneration: 0, generation: 1,
      popupRequests: [popup], game, dialog: { list: () => ({ select() {} }), setText() {} }, list: null, replay() {}
    };
    try {
      await GalacticStoryDialog.prototype.refreshSummary.call(win);
      check(`machine of ${localFaction}: window lists`, win.summaryRowsOrder, [popup.id, mission[i].id]);
    } catch (e) {
      allOk = false;
      console.log(`[dialog] machine of ${localFaction}: failed: ${e.message}`);
    } finally {
      game.localFaction = before;
    }
  }
  // REMOVE_STORY_GOAL / STORY_GOAL_COMPLETED name the goal of the world the event fired for
  const last = page.length - 1;
  story.storyGoals = page.slice().reverse();
  for (const [side, want] of [
    [humans[1], [page[1].id]],
    [humans[0], [page[0].id]],
    ['', page.slice().reverse().map(g => g.id)]
  ]) {
    story.sideContext = side || undefined;
    check(`goals of a firing for ${side || 'every world'}`, story.taggedGoals('Government_Doc_Tag').map(g => g.id), want);
  }
  game.setup.net = null;
  check('single player: the first goal with the tag', story.taggedGoals('Government_Doc_Tag').map(g => g.id), [page[last].id]);
  story.sideContext = wasSide;
  game.setup.net = wasNet;
  console.log(`[dialog] ${allOk ? 'all OK' : 'FAILED'}`);
}
game.net.stop();
