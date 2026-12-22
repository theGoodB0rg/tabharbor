// Runs one tool call: from the arguments an agent sent to the text it gets back, with every rule that applies to all
// tools in one place (whose tab it is, scope, limits, time, the audit log). What a tool does itself is in tools.js.
import { Err } from './errors.js';
import { checkArgs, checkScope, checkUrl, rateWait } from './policy.js';
import { Audit, imageTokens } from './audit.js';
import { AUDIT_FILE, PROBLEMS_FILE } from './config.js';
import { Call } from './call.js';
import { TOOL } from './tools.js';
import { explainWrite } from './writeguard.js';

/** A command Chrome did not answer in time is not a failure that "did nothing". If anything had already reached the
 *  page (input, a navigation, page script), the outcome is unknown and the agent is told to check before repeating:
 *  reporting it as a plain failure is how a chapter got published twice. Otherwise the page is busy and nothing in
 *  this call changed it. Either way, a late answer from Chrome is passed on as a note (see Tab). */
function timedOut(e, tool, tab, call) {
  if (e.code !== 'timeout' || !e.method) return e;
  const name = tool.name, s = Math.max(1, Math.round((call.left() <= 0 ? call.limitMs : e.ms) / 1000));
  if (call.acted || tool.script) {
    tab.unsure = name;
    return new Err('outcome_unknown', `${name} reached the page, but Chrome did not confirm it within ${s}s (no answer to ${e.method}; the page is busy or hung). It may well have taken effect. Check the page (snapshot, or eval of the state you expect) before doing it again. If Chrome answers later, you get a note.${name === 'eval' ? ' A script that awaits something long can be given more time with timeoutMs.' : ''}`);
  }
  return new Err('page_busy', `The page did not answer within ${s}s (${e.method}): it is busy (a heavy re-render or a long-running script) or hung. This call changed nothing, but whatever ran just before it may still be in progress. Wait a few seconds and retry; snapshot with within or interactive:true asks less of the page.`);
}

/** A problem report should never be lost to a wrong field name: any other text given (description, problem…) is
 *  kept as part of "what". */
function foldProblem(tool, p) {
  const extra = Object.entries(p).filter(([k, v]) => !tool.params[k] && typeof v === 'string' && v.trim());
  if (!extra.length) return p;
  const out = Object.fromEntries(Object.entries(p).filter(([k]) => tool.params[k]));
  out.what = [p.what, ...extra.map(([k, v]) => (p.what || extra.length > 1 ? `${k}: ${v}` : v))].filter(Boolean).join('\n\n');
  return out;
}
/** Parameter names agents commonly reach for (taken from the audit log) are accepted for the real ones, so a habit
 *  from another tool costs no extra round trip. A tool that takes a target also takes it as "selector". */
function unalias(tool, params) {
  const map = { ...(tool.params.target && !tool.params.selector && { selector: 'target' }), ...tool.aliases };
  let out = params;
  for (const [from, to] of Object.entries(map)) {
    if (!(from in params) || tool.params[from]) continue;
    if (out === params) out = { ...params };
    const v = out[from]; delete out[from];
    if (to && out[to] === undefined) out[to] = v;
  }
  return out;
}

/** One action, in the words other tasks see in activity: never what was typed, only that something was. */
function describe(name, p, tab) {
  const where = tab ? ` on ${tab.url.slice(0, 100)}` : '';
  if (name === 'navigate' || name === 'tab_open') return `${name} ${p.url || 'about:blank'}`;
  if (name === 'fill' || name === 'type') return `${name} ${p.target || 'focused element'} (${String(p.value ?? p.text ?? '').length} chars)${where}`;
  if (name === 'tab_tag') return p.remove ? `removed tag "${p.tag}"` : `tagged ${p.tab || 'its current tab'} "${p.tag}"`;
  if (name === 'tab_take') return `took over tab "${p.match}"${p.steal ? ' (steal)' : ''}`;
  return `${name} ${p.target || p.key || p.action || p.tab || ''}`.trim() + where;
}

/** Run one tool call for a client connection and write it to the audit log, whatever the outcome. Returns { text, image? }.
 *  @param {Call} call its life: given up by the agent, out of time, whether it has acted (call.js) */
export async function dispatch(broker, connId, name, params = {}, call = new Call()) {
  const seen = {}, started = Date.now();
  let error, msg, result;
  try { return result = await call.run(() => execute(broker, connId, name, params, seen, call)); }
  catch (e) { error = e.code || 'internal'; msg = Audit.message(e); throw e; }
  finally {
    // A call refused before it reached its lease (bad arguments, blocked URL, a lease that already ended) is still
    // attributed to the task that made it.
    let l = seen.lease;
    if (!l) try { l = broker.lease(params.lease, connId); } catch {}
    // Output size is recorded so efficiency can be measured over time (tabharbor stats): ~4 chars per text token,
    // and an image at what it costs a model to look at, not the length of its base64.
    const imgTokens = result?.image ? imageTokens(result.image) : undefined, ms = Date.now() - started, waited = call.began ? call.began - started : 0;
    broker.audit.write({ task: l?.task ?? broker.endedTask(params.lease), lease: (l?.id ?? params.lease)?.slice(0, 4), browser: l?.browser, tool: name,
      args: Audit.args(params, call.inputKind), tab: seen.tabName, url: seen.url, ok: !error, error, msg, ms, queuedMs: waited > 50 ? waited : undefined, slow: call.slow.length ? call.slow : undefined,
      outTokens: Math.ceil((result?.text?.length || 0) / 4) + (imgTokens || 0), img: imgTokens === undefined ? undefined : 1, imgTokens });
  }
}

/** The most a call's work on a tab may take: time for a page to load and for two commands to run into their own limit. */
const limitOf = (tool, cfg) => (tool.limit === false ? Infinity : tool.limit ?? (2 * cfg.commandTimeoutSeconds + cfg.loadWaitSeconds) * 1000);

async function execute(broker, connId, name, params, seen, call) {
  const tool = TOOL.get(name);
  if (!tool) throw new Err('unknown_tool', `No tool "${name}".`);
  if (name === 'report_problem') params = foldProblem(tool, params);
  params = unalias(tool, params);
  checkArgs(tool, params);   // first: a wrong parameter name is the likelier mistake than a missing one
  for (const k of tool.required || []) {
    if (params[k] === undefined || params[k] === null || (params[k] === '' && !tool.allowEmpty?.includes(k))) throw new Err('bad_args', `${name} needs "${k}".`);
  }
  if (params.url && (name === 'navigate' || name === 'tab_open')) checkUrl(broker.cfg, params.url);
  call.limitMs = limitOf(tool, broker.cfg);
  if (tool.on !== 'tab') call.begin();   // a tab's calls begin when their turn on it comes (Tab.run)
  if (name === 'acquire') {
    const l = seen.lease = await broker.acquire(params, params.ownerPid || params.detached ? null : connId);
    const ttl = `${Math.round(l.ttlMs / 60000)} min${l.ttlCapped ? ` (the most this machine allows; you asked for ${params.ttlMinutes})` : ''}`;
    return { text: `lease ${l.id}\nbrowser: ${l.browser}\n${l.profileLabel ? `profile: ${l.profileLabel}\n` : ''}${l.proxy ? `proxy: ${l.proxy} (traffic is captured there)\n` : ''}It owns only the tabs it opens. It is reclaimed after ${ttl} idle, and ends ${broker.cfg.maxLeaseHours} h after it began in any case. Open a tab with tab_open, and call release as soon as you are finished.`, lease: l.id };
  }
  if (name === 'report_problem') {
    try { seen.lease = broker.lease(params.lease, connId); } catch {}
    Audit.reportProblem(PROBLEMS_FILE, AUDIT_FILE, { task: seen.lease?.task, what: params.what, expected: params.expected });
    return { text: `recorded in ${PROBLEMS_FILE}` };
  }
  if (name === 'activity') {
    let viewer = null; try { viewer = broker.lease(params.lease, connId); } catch {}
    return { text: broker.activity(viewer, params.limit) };
  }
  const lease = seen.lease = broker.lease(params.lease, connId);
  broker.touch(lease);
  // A task given an allowlist stays on it; a task given a rate limit is smoothed to it. Applies to anything that
  // reaches the network with a URL of its own (navigate, open a tab, send a request, take over a tab).
  if (tool.net) { if (params.url) checkScope(lease, params.url, name === 'request' ? 'request' : 'open'); await rateWait(lease); }
  lease.busy++;
  try {
    let out, tab;
    if (tool.on === 'lease') out = await tool.run(broker, lease, params);
    else {
      tab = broker.tab(lease, params.tab);
      seen.tabName = params.tab || lease.current; seen.url = tab.url;
      const go = () => {   // checked when its turn comes, not when it was sent: the calls before it may have changed both
        // A tab handed to the user is theirs until the handoff ends: the task may look, not act.
        if (tab.handoff && name !== 'handoff' && !tool.reads) throw new Err('with_user', `${seen.tabName} is with the user (handoff: "${tab.handoff.ask}"), so ${name} is refused until they finish. Call handoff to wait for them, or handoff with cancel:true to take the tab back.`);
        // A tab that has ended up on a blocked or out-of-scope site can only be navigated away from.
        if (name !== 'navigate' && name !== 'back') { checkUrl(broker.cfg, tab.url, 'act on'); checkScope(lease, tab.url, 'act on'); }
        return tool.run(tab, params, broker.cfg, lease);
      };
      const turn = tool.queue === false ? (call.begin(), (async () => go())()) : tab.run(go);
      out = await turn.catch((e) => { throw explainWrite(timedOut(e, tool, tab, call)); });
      if (tool.pins) tool.pins(params) ? tab.pinned.add(name) : tab.pinned.delete(name);
    }
    const res = typeof out === 'string' ? { text: out } : out;
    if (!tool.reads) broker.record(lease, describe(name, params, tab));
    tab ||= lease.tabs.get(lease.current);
    // Whatever the call was, a dialog it raised is told with it, not with a later one.
    if (tab && !tab.gone && !tool.reads && !tool.data) res.text = await tab.dialogNote(res.text);
    const clash = tab && !tab.gone && broker.sameSite(lease, tab);
    if (clash) lease.notes.push(clash);
    // Tools that return page data keep their output exact; notes wait for the next ordinary call.
    const notes = tool.data ? [] : broker.takeNotes(lease);
    if (notes.length) res.text += '\n' + notes.map((n) => `Note: ${n}`).join('\n');
    return res;
  } finally { lease.busy--; broker.touch(lease); }
}
