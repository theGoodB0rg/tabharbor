// The frames of one tab. Two things keep a frame apart from the page around it, and this is the one place that knows
// about either:
//   its session   a frame from another site is a target of its own with its own session (an "out-of-process iframe"),
//                 at any depth; every other frame lives in the session of the page around it
//   its origin    script can step into a frame, and out of it, only when both have the same origin
// So a tab is made of one or more "pages" (session + script context) between which script cannot reach. Everything else
// works on such pages and elements in them, and asks here for the way from one to another.
//
// Mouse and keyboard input always goes to the tab's own session, in the tab's own coordinates: Chrome routes it to the
// frame that is there (or that has the focus), as it does for a person's hand.
export class Frames {
  #tab; #children = new Map();   // sessionId -> { sessionId, frameId, parent: sessionId of the page around it }
  #contexts = new Map();         // frameId -> { session, id }: the script context of each frame's current document

  constructor(tab) { this.#tab = tab; }

  async start() {
    const t = this.#tab;
    t.onAny('Target.attachedToTarget', (p, from) => this.#attach(p, from));
    t.onAny('Target.detachedFromTarget', (p) => this.#drop(p.sessionId));
    t.onAny('Runtime.executionContextCreated', ({ context: c }, session) => { if (c.auxData?.isDefault) this.#contexts.set(c.auxData.frameId, { session, id: c.id }); });
    t.onAny('Page.frameDetached', ({ frameId, reason }) => { if (reason !== 'swap') this.#contexts.delete(frameId); });
    await this.#follow(t.sessionId);
  }
  // Frames of other sites attach by themselves, each on the session of the page that holds it.
  #follow(session) { return this.#tab.send('Target.setAutoAttach', { autoAttach: true, flatten: true, waitForDebuggerOnStart: false }, undefined, session).catch(() => {}); }

  async #attach({ sessionId, targetInfo }, parent) {
    if (!targetInfo || !/^(iframe|page)$/.test(targetInfo.type)) return;
    this.#children.set(sessionId, { sessionId, frameId: targetInfo.targetId, parent });
    for (const m of ['Page.enable', 'Runtime.enable', 'DOM.enable']) await this.#tab.send(m, {}, undefined, sessionId).catch(() => {});
    await this.#follow(sessionId);
  }
  #drop(sessionId) {
    if (!this.#children.delete(sessionId)) return;
    for (const c of [...this.#children.values()]) if (c.parent === sessionId) this.#drop(c.sessionId);
  }

  /** Is this one of the tab's own sessions? */
  has(session) { return session === this.#tab.sessionId || this.#children.has(session); }
  /** The sessions of the frames from other sites. */
  children() { return [...this.#children.keys()]; }
  /** Every session of the tab, its own first. */
  sessions() { return [this.#tab.sessionId, ...this.children()]; }
  /** Every frame id of the tab. */
  async ids() {
    const ids = new Set([...this.#children.values()].map((c) => c.frameId));
    for (const f of await this.#tree(this.#tab.sessionId)) ids.add(f.id);
    return ids;
  }
  async #tree(session) {
    const out = [], walk = (t, around) => { out.push({ ...t.frame, around }); for (const c of t.childFrames || []) walk(c, t.frame); };
    walk((await this.#tab.send('Page.getFrameTree', {}, undefined, session)).frameTree, null);
    return out;
  }

  /** The tab's own page. */
  get own() { return { session: this.#tab.sessionId }; }
  /** The page in the frame with this id, seen from `session`, the one of the <iframe> element. */
  pageIn(frameId, session) {
    const child = [...this.#children.values()].find((c) => c.frameId === frameId);
    if (child) return { session: child.sessionId, frameId, holder: child.parent };
    const c = this.#contexts.get(frameId);
    return c?.session === session ? { session, contextId: c.id, frameId, holder: session } : null;
  }
  /** Every page of the tab that script cannot reach from the page around it; the tab's own is not among them. */
  async apart() {
    if (this.#contexts.size < 2 && !this.#children.size) return [];
    const out = this.children().map((s) => this.pageIn(this.#children.get(s).frameId));
    for (const session of this.sessions()) {
      for (const f of await this.#tree(session).catch(() => [])) if (f.around && f.securityOrigin !== f.around.securityOrigin) out.push(this.pageIn(f.id, session));
    }
    return out.filter(Boolean);
  }

  /** The <iframe> element holding a page: { objectId, session } in the page around it; null for the tab's own page. */
  async holder(page) { return page.frameId ? { objectId: await this.#element(page.frameId, page.holder), session: page.holder } : null; }
  async #element(frameId, session) {
    const { backendNodeId } = await this.#tab.send('DOM.getFrameOwner', { frameId }, undefined, session);
    return (await this.#tab.send('DOM.resolveNode', { backendNodeId }, undefined, session)).object.objectId;
  }
  holderOfSession(session) { const c = this.#children.get(session); return this.holder({ frameId: c?.frameId, holder: c?.parent }); }
  /** The same for the page whose document this is (an object of `session`). */
  async holderOf(documentId, session) {
    const node = async (params) => (await this.#tab.send('DOM.describeNode', params, undefined, session)).node;
    const doc = (await node({ objectId: documentId })).backendNodeId;
    for (const f of (await this.#tree(session)).slice(1)) {
      const objectId = await this.#element(f.id, session).catch(() => null);
      if (objectId && (await node({ objectId, depth: 1, pierce: true })).contentDocument?.backendNodeId === doc) return { objectId, session };
    }
    return this.holderOfSession(session);
  }
}
