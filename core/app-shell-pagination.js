(function () {
  "use strict";

  const VERSION = "0.7.5 Beta 7";
  // Development diagnostics are disabled in release builds. Set DEBUG to true
  // locally when a live AppShell investigation needs an in-memory event log.
  const DEBUG = false;
  const TEST_MODE = globalThis.__CHATGPT_EDIT_PAGINATION_PATCH_TEST__ === true;
  const DIAGNOSTICS_ENABLED = DEBUG || TEST_MODE;
  const SHELL_ATTRIBUTE = "data-codex-window-type";
  const USER_BUBBLE = "[data-user-message-bubble]";
  const ASSISTANT_MESSAGE = "[data-chatgpt-selection-message-id]";
  const MODEL_INFO = "[data-message-model-info]";
  const CONTROLS = "[data-batch-edit-pagination]";
  const ASSISTANT_CONTROLS = "[data-batch-assistant-pagination]";
  const VERSION_GROUP_CLASS = "flex items-center gap-0.5 text-xs text-secondary select-none";
  const VERSION_BUTTON_CLASS = "no-drag cursor-interaction items-center select-none disabled:cursor-default aria-disabled:cursor-default focus:outline-hidden disabled:opacity-40 aria-disabled:opacity-40 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-0 whitespace-nowrap flex border gap-1 rounded-full electron:rounded-md text-tertiary not-disabled:not-aria-disabled:hover:bg-primary-ghost-hover data-[state=open]:bg-primary-ghost-hover border-transparent electron:p-1 electron:[&>svg]:icon-sm flex items-center justify-center p-0.5";
  const CLIENT_MESSAGES = {
    previous: { id: "chatgpt.versions.previous", defaultMessage: "Previous version" },
    next: { id: "chatgpt.versions.next", defaultMessage: "Next version" },
    group: { id: "chatgpt.versions.title", defaultMessage: "Versions" },
    previousResponse: { id: "chatgptConversations.regenerate.previous", defaultMessage: "Previous response" },
    nextResponse: { id: "chatgptConversations.regenerate.next", defaultMessage: "Next response" },
    failed: { id: "chatgptConversations.regenerate.selectFailed", defaultMessage: "Failed to switch response" },
  };
  const RUNTIME_HINT = /\/633146\.[a-z0-9]+\.js$/;
  const MAX_GRAPHS = 3;
  const MAX_EVENTS = 500;
  const graphs = new Map();
  const scopeAdapters = new WeakMap();
  const controlMessages = new WeakMap();
  const pendingConversations = new Set();
  const historyLoads = new Map();
  const activityWatches = new Set();
  const disabledNativeButtons = new Map();
  const guardedNativeButtons = new WeakSet();
  const conversationErrors = new Map();
  const attemptedRuntimeUrls = new Set();
  const warned = new Set();
  const wrappedHistoryFactories = new WeakSet();
  const historyLoaders = new WeakMap();
  const nativeActionKinds = new WeakMap();
  const controlIcons = new WeakMap();
  const failedIconFactories = new WeakSet();
  let nativeIcons = null;
  let nativeIconScanSize = "";
  let nativeArrowTemplate = null;
  let nativeArrowButtonClass = VERSION_BUTTON_CLASS;
  const diagnostics = DIAGNOSTICS_ENABLED ? {
    version: VERSION,
    installedAt: new Date().toISOString(),
    renders: 0,
    contextScans: 0,
    scopeScans: 0,
    scopeHydrations: 0,
    scopeHydrationFailures: 0,
    runtimeImports: 0,
    runtimeImportFailures: 0,
    switcherScans: 0,
    switcher: null,
    graphSummaries: 0,
    fullHistoryLoads: 0,
    events: [],
  } : null;
  let runtime = null;
  let switcher = null;
  let switcherModuleIds = [];
  let activityAdapter = null;
  let resolveNativeConversationId = null;
  let identityScanSize = -1;
  let runtimeDiscovery = null;
  let frame = null;
  let observer = null;
  let rootObserver = null;
  let stopped = false;
  let pass = 0;
  let graphRevision = 0;
  let historySequence = 0;
  let historyRegistration = null;
  const factoryImportWatches = new WeakMap();
  let workEditor = null;
  let companion = null;
  const callCompanion = (method, ...args) => {
    if (!companion) return;
    try { return companion[method]?.(...args); }
    catch (error) {
      const failed = companion;
      companion = null;
      try { failed.stop?.(); } catch { /* The arrows do not depend on optional UI. */ }
      warnOnce("companion-failed", "An optional panel was disabled after an error.", { error: String(error) });
    }
  };

  const record = (type, details = {}) => {
    if (!diagnostics) return;
    diagnostics.events.push({ at: new Date().toISOString(), type, ...details });
    if (diagnostics.events.length > MAX_EVENTS) diagnostics.events.splice(0, diagnostics.events.length - MAX_EVENTS);
  };

  const warnOnce = (key, message, details = {}) => {
    if (warned.has(key)) return;
    warned.add(key);
    const build = document.documentElement?.getAttribute("data-build") ?? "unknown";
    console.warn(`[Edit Pagination][AppShell] ${message} (build ${build})`, details);
    record("warning", { key, message, build, ...details });
  };

  const isShell = () => document.documentElement?.hasAttribute(SHELL_ATTRIBUTE) === true;

  const cloneNode = (node) => ({
    ...node,
    children: Array.isArray(node?.children)
      ? node.children.filter((childId) => typeof childId === "string")
      : [],
  });

  const cloneMapping = (mapping) => Object.fromEntries(
    Object.entries(mapping ?? {})
      .filter(([, node]) => node && typeof node === "object")
      .map(([id, node]) => [id, cloneNode(node)]),
  );

  const compactMapping = (source) => {
    const compact = {};
    for (const [id, node] of Object.entries(source ?? {})) {
      if (!node || typeof node !== "object") continue;
      const role = typeof node.message?.author?.role === "string" ? node.message.author.role : null;
      const contentType = typeof node.message?.content?.content_type === "string"
        ? node.message.content.content_type
        : null;
      const parts = Array.isArray(node.message?.content?.parts) ? node.message.content.parts : [];
      const hidden = node.message?.metadata?.is_visually_hidden_from_conversation === true;
      const recipient = typeof node.message?.recipient === "string" ? node.message.recipient : null;
      const channel = typeof node.message?.channel === "string" ? node.message.channel : null;
      compact[id] = {
        parent: typeof node.parent === "string" ? node.parent : null,
        children: Array.isArray(node.children)
          ? node.children.filter((childId) => typeof childId === "string")
          : [],
        role,
        createTime: Number.isFinite(node.message?.create_time) ? node.message.create_time : null,
        visibleRole: !hidden && role === "user"
          ? "user"
          : !hidden && role === "assistant" &&
            (recipient === null || recipient === "all") &&
            (channel === null || channel === "final") &&
            (contentType === null || contentType === "text" || contentType === "multimodal_text") &&
            parts.some((part) =>
            typeof part === "string" ? part.length > 0 : part != null)
            ? "assistant"
            : null,
      };
    }
    return compact;
  };

  const userVariantAnchor = (graph, messageId) => {
    const node = graph?.mapping?.[messageId];
    if (node?.role !== "user" || !node.parent) return null;
    let cursor = node.parent;
    let highestTransparent = cursor;
    const visited = new Set();
    while (cursor && !visited.has(cursor)) {
      visited.add(cursor);
      const candidate = graph.mapping[cursor];
      if (!candidate) break;
      if (candidate.visibleRole) return cursor;
      highestTransparent = cursor;
      cursor = candidate.parent;
    }
    return highestTransparent;
  };

  const userVariants = (graph, messageId) => {
    const anchor = userVariantAnchor(graph, messageId);
    if (!anchor) return [];
    const result = [];
    const queue = [...(graph.mapping[anchor]?.children ?? [])];
    const visited = new Set([anchor]);
    while (queue.length) {
      const id = queue.shift();
      if (visited.has(id)) continue;
      visited.add(id);
      const node = graph.mapping[id];
      if (!node) continue;
      if (node.visibleRole) {
        if (node.visibleRole === "user") result.push(id);
        continue;
      }
      queue.push(...node.children);
    }
    if (!result.includes(messageId)) return [];
    return result.sort((left, right) => {
      const leftTime = graph.mapping[left]?.createTime;
      const rightTime = graph.mapping[right]?.createTime;
      if (leftTime === null && rightTime === null) return 0;
      if (leftTime === null) return 1;
      if (rightTime === null) return -1;
      return leftTime - rightTime;
    });
  };

  const assistantVariants = (graph, messageId) => {
    const node = graph?.mapping?.[messageId];
    if (node?.visibleRole !== "assistant" || !node.parent) return [];
    let anchor = node.parent;
    const parents = new Set([messageId]);
    while (anchor && !parents.has(anchor)) {
      parents.add(anchor);
      const candidate = graph.mapping[anchor];
      if (!candidate) return [];
      if (candidate.visibleRole === "user") break;
      if (candidate.visibleRole === "assistant") return [];
      anchor = candidate.parent;
    }
    if (graph.mapping[anchor]?.visibleRole !== "user") return [];
    const result = [];
    const queue = [...(graph.mapping[anchor]?.children ?? [])];
    const visited = new Set([anchor]);
    while (queue.length) {
      const id = queue.shift();
      if (visited.has(id)) continue;
      visited.add(id);
      const candidate = graph.mapping[id];
      if (!candidate) continue;
      if (candidate.visibleRole) {
        if (candidate.visibleRole === "assistant") result.push(id);
        continue;
      }
      queue.push(...candidate.children);
    }
    if (!result.includes(messageId)) return [];
    return result.sort((left, right) => {
      const leftTime = graph.mapping[left]?.createTime;
      const rightTime = graph.mapping[right]?.createTime;
      if (leftTime === null && rightTime === null) return 0;
      if (leftTime === null) return 1;
      if (rightTime === null) return -1;
      return leftTime - rightTime;
    });
  };

  const mergeMappings = (batchMapping, liveMapping, authoritative = true) => {
    const merged = cloneMapping(batchMapping);
    for (const [id, liveNode] of Object.entries(liveMapping ?? {})) {
      if (!liveNode || typeof liveNode !== "object") continue;
      const batchNode = merged[id];
      if (!batchNode) {
        merged[id] = cloneNode(liveNode);
        continue;
      }
      merged[id] = {
        ...batchNode,
        ...liveNode,
        // Only a full server graph can override the synthetic parent of a
        // paginated slice. A cached slice must accept native prepend updates.
        parent: authoritative ? batchNode.parent : liveNode.parent,
        children: [...new Set([...(batchNode.children ?? []), ...(liveNode.children ?? [])])],
      };
    }
    // The paginated shell adds shortcut child edges when it rebases a retained
    // slice onto its synthetic root. Those edges are not real graph branches
    // and make the native assistant pager count duplicate responses. Keep only
    // edges that agree with the child's authoritative parent, then rebuild any
    // missing parent-to-child links below.
    for (const [id, node] of Object.entries(merged)) {
      node.children = [...new Set(node.children ?? [])]
        .filter((childId) => merged[childId]?.parent === id);
    }
    for (const [id, node] of Object.entries(merged)) {
      if (!node.parent || !merged[node.parent]) continue;
      const parent = merged[node.parent];
      if (!parent.children.includes(id)) parent.children = [...parent.children, id];
    }
    return merged;
  };

  const createGraphState = (payload, authoritative = true) => {
    if (!payload || typeof payload !== "object" || !payload.mapping || typeof payload.mapping !== "object") {
      return null;
    }
    const conversationId = String(payload.conversation_id ?? payload.id ?? "");
    if (!conversationId) return null;
    const batchMapping = cloneMapping(payload.mapping);
    return {
      conversationId,
      currentNode: typeof payload.current_node === "string" ? payload.current_node : null,
      authoritative,
      batchMapping,
      liveMapping: batchMapping,
      mapping: compactMapping(batchMapping),
      revision: ++graphRevision,
      // Applied mappings belong to the cached graph's lifetime. A long-lived
      // AppScope adapter must not retain histories after graph eviction.
      scopeApplications: new WeakMap(),
    };
  };

  const graphSummary = (graph) => {
    if (diagnostics) diagnostics.graphSummaries++;
    const userGroups = new Set();
    const assistantGroups = new Set();
    let maxUserVariants = 0;
    for (const [id, node] of Object.entries(graph.mapping)) {
      if (!Array.isArray(node.children)) continue;
      if (node.role === "user") {
        const ids = userVariants(graph, id);
        if (ids.length > 1) {
          userGroups.add(ids.join("\0"));
          maxUserVariants = Math.max(maxUserVariants, ids.length);
        }
      }
      if (node.visibleRole === "assistant") {
        const ids = assistantVariants(graph, id);
        if (ids.length > 1) assistantGroups.add(ids.join("\0"));
      }
    }
    return {
      conversationId: graph.conversationId,
      currentNode: graph.currentNode,
      mappingCount: Object.keys(graph.mapping).length,
      userVariantGroups: userGroups.size,
      assistantVariantGroups: assistantGroups.size,
      maxUserVariants,
    };
  };

  const workspaceVisible = (element) => {
    if (!element?.isConnected || element.closest('[hidden], [aria-hidden="true"], [inert]')) return false;
    for (let current = element; current; current = current.parentElement) {
      const style = getComputedStyle(current);
      if (style.display === "none" || style.visibility === "hidden" || style.contentVisibility === "hidden") return false;
    }
    return true;
  };

  // Retained AppShell workspaces stay connected. Only visible owners should
  // renew DOM controls/subscriptions or protect history from cache eviction.
  const workspaceVisibility = new Map();
  let workspaceObserver = null, workspaceTargets = new Set();
  const stopWorkspaceWatch = () => {
    workspaceObserver?.disconnect();
    workspaceObserver = null;
    workspaceTargets.clear(); workspaceVisibility.clear();
  };
  const updateWorkspaceWatch = () => {
    workspaceVisibility.clear();
    const targets = new Set();
    for (const main of document.querySelectorAll("main")) {
      workspaceVisibility.set(main, workspaceVisible(main));
      for (let element = main; element; element = element.parentElement) targets.add(element);
    }
    if (targets.size === workspaceTargets.size && [...targets].every((element) => workspaceTargets.has(element))) return;
    workspaceObserver?.disconnect();
    workspaceTargets = targets;
    if (!targets.size) return;
    workspaceObserver ??= new MutationObserver(() => {
      if ([...workspaceVisibility].some(([main, visible]) => workspaceVisible(main) !== visible)) schedule();
    });
    for (const element of targets) workspaceObserver.observe(element, {
      attributes: true, attributeFilter: ["class", "style", "hidden", "aria-hidden", "inert"],
    });
  };
  const activeWorkspace = (element) => {
    const main = element.closest("main");
    return main && workspaceVisibility.has(main) ? workspaceVisibility.get(main) : workspaceVisible(element);
  };

  const trimGraphs = () => {
    if (graphs.size <= MAX_GRAPHS) return;
    const protectedIds = new Set([...pendingConversations, ...historyLoads.keys()]);
    const pathMatch = location.pathname.match(/(?:^|\/)c\/([^/?#]+)/);
    if (pathMatch) protectedIds.add(pathMatch[1]);
    for (const controls of document.querySelectorAll(CONTROLS)) {
      if (controls.dataset.conversationId && workspaceVisible(controls)) protectedIds.add(controls.dataset.conversationId);
    }
    while (graphs.size > MAX_GRAPHS) {
      const victim = [...graphs.keys()].find((conversationId) => !protectedIds.has(conversationId));
      if (!victim) break;
      graphs.delete(victim);
    }
  };
  const storeGraph = (graph) => {
    graphs.delete(graph.conversationId);
    graphs.set(graph.conversationId, graph);
    trimGraphs();
  };

  const getFiber = (element) => Object.getOwnPropertyNames(element)
    .find((name) => name.startsWith("__reactFiber$") || name.startsWith("__reactInternalInstance$"));

  const currentFiber = (fiber) => {
    const alternate = fiber?.alternate;
    if (!alternate) return fiber;
    let left = fiber;
    let right = alternate;
    for (let depth = 0; left && right && depth < 100; depth++) {
      const leftParent = left.return;
      const rightParent = right.return;
      if (!leftParent || !rightParent) break;
      if (leftParent === rightParent || leftParent.child === rightParent.child) {
        for (let child = leftParent.child; child; child = child.sibling) {
          if (child === left) return fiber;
          if (child === right) return alternate;
        }
      }
      if (leftParent !== rightParent &&
          leftParent.alternate !== rightParent && rightParent.alternate !== leftParent) break;
      left = leftParent;
      right = rightParent;
    }
    const rootOf = (candidate) => {
      let root = candidate;
      for (let depth = 0; root?.return && depth < 200; depth++) root = root.return;
      return root;
    };
    const leftRoot = rootOf(fiber);
    const rightRoot = rootOf(alternate);
    const activeRoot = leftRoot?.stateNode?.current ?? rightRoot?.stateNode?.current;
    if (leftRoot !== rightRoot && activeRoot === rightRoot) return alternate;
    return fiber;
  };

  const nativePropsFor = (element) => {
    const propsKey = Object.getOwnPropertyNames(element).find((name) => name.startsWith("__reactProps$"));
    if (propsKey) return element[propsKey];
    const fiberKey = getFiber(element);
    return currentFiber(fiberKey ? element[fiberKey] : null)?.memoizedProps;
  };

  const intlFor = (element) => {
    // A ProseMirror editor or injected control may sit below a React-owned host.
    for (let host = element, hostDepth = 0; host && hostDepth < 8; host = host.parentElement, hostDepth++) {
      const key = getFiber(host);
      if (!key) continue;
      let fiber = currentFiber(host[key]);
      for (let depth = 0; fiber && depth < 100; depth++, fiber = fiber.return) {
        const intl = fiber.memoizedProps?.value;
        if (typeof intl?.formatMessage === "function") return intl;
        for (let context = fiber.dependencies?.firstContext; context; context = context.next) {
          if (typeof context.memoizedValue?.formatMessage === "function") return context.memoizedValue;
        }
      }
    }
    return null;
  };

  const clientText = (element, descriptor) => {
    const intl = intlFor(element);
    if (intl) {
      try {
        const value = intl.formatMessage(descriptor);
        if (typeof value === "string" && value && value !== descriptor.id) return value;
      } catch { /* Use the native default while the locale provider is unavailable. */ }
    }
    return descriptor.defaultMessage;
  };

  const hasMessageId = (value, id, depth = 0) => {
    if (!value || depth > 8) return false;
    if (Array.isArray(value)) return value.some((entry) => hasMessageId(entry, id, depth + 1));
    if (typeof value !== "object") return false;
    return value.props?.id === id || hasMessageId(value.props?.children, id, depth + 1);
  };

  const nativeArrowPair = (wrapper) => {
    if (!wrapper || wrapper.closest(CONTROLS) || !wrapper.closest(".turn-action-controls")) return null;
    const buttons = [...wrapper.children].filter((child) => child.tagName === "BUTTON");
    if (buttons.length !== 2 || wrapper.querySelectorAll("button").length !== 2 ||
        !/^\s*\d+\s*\/\s*\d+\s*$/.test(wrapper.textContent ?? "")) return null;
    return { wrapper, previous: buttons[0], next: buttons[1] };
  };

  const nativeActionFor = (button) => {
    if (button.closest(CONTROLS)) return null;
    const pair = nativeArrowPair(button.parentElement);
    if (pair) return pair.previous === button ? "previous" : "next";
    const props = nativePropsFor(button);
    const source = typeof props?.onClick === "function" ? Function.prototype.toString.call(props.onClick) : "";
    if (hasMessageId(props?.children, "chatgpt.versions.open") ||
        (source.includes("usesVersionsEndpoint:") && source.includes("messageId:"))) return "versions";
    if ((source.includes('action:"edit"') && source.includes('surface:"user_message"')) ||
        (source.includes("renderFormat:") && source.includes("message:"))) return "edit";
    if (hasMessageId(props?.children, "codex.userMessage.sendEditedMessage") ||
        (button.type === "submit" && button.closest("form")?.querySelector('textarea, [contenteditable="true"]'))) return "send-edit";
    const key = getFiber(button);
    let fiber = currentFiber(key ? button[key] : null);
    for (let depth = 0; fiber && depth < 40; depth++, fiber = fiber.return) {
      const type = fiber.type;
      const component = typeof type === "function" ? type : type?.render ?? type?.type;
      if (typeof component !== "function") continue;
      if (!nativeActionKinds.has(component)) {
        const source = candidateSource(component);
        nativeActionKinds.set(component,
          source.includes("chatgpt.versions.open") ? "versions" :
            source.includes("chatgptConversations.messageActions.more") ? "more" :
            source.includes("chatgptConversations.regenerate.label") ? "regenerate" : null);
      }
      const action = nativeActionKinds.get(component);
      if (action) return action;
    }
    return null;
  };

  const nativeButtonFor = (root, action) => [...root.querySelectorAll("button")]
    .find((button) => nativeActionFor(button) === action) ?? null;

  const isScope = (value) => value && typeof value === "object" &&
    value.scope?.__scopeBrand === "AppScope" && typeof value.get === "function";

  const scopeInHooks = (hook) => {
    for (let index = 0; hook && index < 150; index++, hook = hook.next) {
      if (isScope(hook.memoizedState)) return hook.memoizedState;
      if (isScope(hook.memoizedState?.current)) return hook.memoizedState.current;
      // React stores useMemo results as [value, dependencies]. The scope still
      // needs the same AppScope brand; other memoized values are not searched.
      if (Array.isArray(hook.memoizedState) && isScope(hook.memoizedState[0])) return hook.memoizedState[0];
    }
    return null;
  };

  const readContext = (message, requestedItemType = null) => {
    if (diagnostics) diagnostics.contextScans++;
    const assistantId = message.getAttribute("data-chatgpt-selection-message-id");
    const itemType = requestedItemType ?? (message.matches(USER_BUBBLE) ? "user-message" : "assistant-message");
    const key = getFiber(message);
    let fiber = currentFiber(key ? message[key] : null);
    let scope = null;
    let context = null;
    for (let depth = 0; fiber && depth < 100; depth++, fiber = fiber.return) {
      scope ??= scopeInHooks(fiber.memoizedState);
      const props = fiber.memoizedProps;
      if (!context && props && typeof props === "object" &&
          props.item?.type === itemType && typeof props.item.messageId === "string" &&
          (itemType === "user-message" || props.item.messageId === assistantId) &&
          typeof props.conversationId === "string") {
        context = { conversationId: props.conversationId, messageId: props.item.messageId };
      }
    }
    return scope && context ? { ...context, scope } : null;
  };

  const scanConversationIdentity = () => {
    if (resolveNativeConversationId || !runtime?.c || !runtime?.m) return;
    const modules = Object.entries(runtime.c);
    if (modules.length === identityScanSize) return;
    identityScanSize = modules.length;
    // The native mapping resolver follows the local-chatgpt identity family.
    // Inspect loaded exports only; do not initialize other client modules.
    const identityModules = Object.entries(runtime.m)
      .filter(([, factory]) => candidateSource(factory).includes('"local-chatgpt:"'))
      .map(([id]) => id);
    const candidates = new Set();
    for (const [id, module] of modules) {
      const factorySource = candidateSource(runtime.m[id]);
      if (!identityModules.some((identityId) => factorySource.includes(`("${identityId}")`))) continue;
      let names;
      try { names = Object.keys(module?.exports ?? {}); } catch { continue; }
      for (const name of names) {
        let candidate;
        try { candidate = module.exports[name]; } catch { continue; }
        if (typeof candidate !== "function" || candidate.length !== 2) continue;
        const source = candidateSource(candidate).replace(/\s+/g, "");
        if (/^function[^(]*\([^)]*\)\{returnnull==[^{}]+\?\?[^{}]+\}$/.test(source)) candidates.add(candidate);
      }
    }
    if (candidates.size === 1) resolveNativeConversationId = [...candidates][0];
  };

  const conversationKey = (context) => {
    const id = context?.conversationId;
    if (typeof id !== "string" || !id) return null;
    if (!id.startsWith("local-chatgpt:") || !context.scope) return id;
    if (!resolveNativeConversationId) scanConversationIdentity();
    if (resolveNativeConversationId) {
      try {
        const resolved = resolveNativeConversationId((atom, key) => context.scope.get(atom, key), id);
        if (typeof resolved === "string" && resolved) return resolved;
      } catch {
        // An unregistered local conversation retains its own isolated key.
      }
    }
    return id;
  };

  const ownsGraph = (context, graph) => graph?.conversationId === conversationKey(context);

  const nativeConversationBusy = (scope, conversationId) => {
    if (!activityAdapter) return null;
    try {
      const busy = activityAdapter.read(scope, conversationId);
      return typeof busy === "boolean" ? busy : null;
    } catch {
      return null;
    }
  };

  const conversationActivity = (context) => {
    const id = conversationKey(context);
    if (pendingConversations.has(id) || historyLoads.has(id) || historyLoads.has(context.conversationId)) return true;
    return nativeConversationBusy(context.scope, context.conversationId);
  };
  const conversationBusy = (context) => conversationActivity(context) !== false;

  const watchConversationActivity = (context, currentPass) => {
    const owner = context.scope.node ?? context.scope;
    let entry = [...activityWatches].find((item) =>
      item.owner === owner && item.conversationId === context.conversationId);
    if (entry) {
      entry.pass = currentPass;
      return;
    }
    if (!activityAdapter || typeof context.scope.watch !== "function") return;
    entry = { owner, conversationId: context.conversationId, pass: currentPass, busy: undefined, stop: null };
    activityWatches.add(entry);
    try {
      entry.stop = context.scope.watch((scope) => {
        const busy = nativeConversationBusy(scope, entry.conversationId);
        if (busy !== entry.busy) {
          entry.busy = busy;
          schedule();
        }
      });
    } catch (error) {
      activityWatches.delete(entry);
      warnOnce("activity-watch", "The conversation activity subscription could not be installed.", { error: String(error) });
    }
  };

  const releaseActivityWatches = (currentPass) => {
    for (const entry of activityWatches) {
      if (entry.pass === currentPass) continue;
      if (typeof entry.stop === "function") entry.stop();
      activityWatches.delete(entry);
    }
  };

  const restoreNativeButton = (button, originalDisabled) => {
    // React commits host props here; Fiber/alternate props can still describe
    // the busy render. Restore the native value, including an omitted false.
    const propsKey = Object.getOwnPropertyNames(button)
      .find((name) => name.startsWith("__reactProps$"));
    const key = propsKey ? null : getFiber(button);
    const props = propsKey ? button[propsKey] : currentFiber(key ? button[key] : null)?.memoizedProps;
    button.disabled = props && typeof props === "object" ? Boolean(props.disabled) : originalDisabled;
  };

  const releaseNativeButton = (button, saved) => {
    saved.observer.disconnect();
    disabledNativeButtons.delete(button);
    restoreNativeButton(button, saved.originalDisabled);
  };

  const blockNativeAssistantButtons = (wrapper, message, busy, currentPass) => {
    for (const button of wrapper.querySelectorAll("button")) {
      controlMessages.set(button, message);
      if (!guardedNativeButtons.has(button)) {
        button.addEventListener("click", (event) => {
          const owner = controlMessages.get(button);
          const context = owner?.isConnected ? readContext(owner) : null;
          if (context && conversationActivity(context) === true) {
            event.preventDefault();
            event.stopImmediatePropagation();
          }
        }, true);
        guardedNativeButtons.add(button);
      }
      let saved = disabledNativeButtons.get(button);
      if (busy) {
        if (!saved) {
          // A native React commit can change disabled while our operation is
          // still pending. Observe only this arrow, only while we hold it.
          const disabledObserver = new MutationObserver(() => {
            if (stopped || button.disabled || !disabledNativeButtons.has(button)) return;
            const owner = controlMessages.get(button);
            const context = button.isConnected && owner?.isConnected ? readContext(owner) : null;
            if (context && conversationActivity(context) === true) button.disabled = true;
            else schedule();
          });
          saved = { originalDisabled: button.disabled, pass: currentPass, observer: disabledObserver };
          disabledNativeButtons.set(button, saved);
          disabledObserver.observe(button, { attributes: true, attributeFilter: ["disabled"] });
        }
        saved.pass = currentPass;
        if (!button.disabled) button.disabled = true;
      } else if (saved) {
        releaseNativeButton(button, saved);
      }
    }
  };

  const releaseNativeButtons = (currentPass) => {
    for (const [button, saved] of disabledNativeButtons) {
      if (saved.pass === currentPass) continue;
      releaseNativeButton(button, saved);
    }
  };

  const mappingScore = (value, graph, messageId) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return -1;
    if (!value[messageId] && !(graph?.currentNode && value[graph.currentNode])) return -1;
    const nodes = Object.values(value);
    if (!nodes.some((node) => node && typeof node === "object" &&
        Array.isArray(node.children) && "parent" in node && "message" in node)) return -1;
    let knownNodes = 0;
    for (const id of Object.keys(graph?.mapping ?? {})) if (value[id]) knownNodes++;
    return knownNodes * 100 + Math.min(nodes.length, 99);
  };

  const adapterCacheFor = (scope) => {
    const owner = scope.node ?? scope;
    let cache = scopeAdapters.get(owner);
    if (!cache) {
      cache = new Map();
      scopeAdapters.set(owner, cache);
    }
    for (const id of cache.keys()) if (!graphs.has(id)) cache.delete(id);
    return cache;
  };

  const discoverScopeAdapter = (context, graph) => {
    const conversationId = conversationKey(context);
    const families = context.scope.node?.familyBindings;
    if (!families || typeof families.keys !== "function") return null;
    const cache = adapterCacheFor(context.scope);
    const cached = cache.get(conversationId);
    if (cached) {
      try {
        const value = cached.familyCount === families.size && families.has(cached.mappingSignal) ?
          context.scope.get(cached.mappingSignal, conversationId) : null;
        if (value?.[context.messageId] || (graph?.currentNode && value?.[graph.currentNode])) return cached;
      } catch { /* The previous binding is no longer usable. */ }
      cache.delete(conversationId);
    }
    if (diagnostics) diagnostics.scopeScans++;
    let best = null;
    let tied = false;
    for (const atom of families.keys()) {
      if (atom?.kind !== "signal-family") continue;
      let value;
      try {
        value = context.scope.get(atom, conversationId);
      } catch {
        continue;
      }
      const score = mappingScore(value, graph, context.messageId);
      if (score < 0 || (best && best.score > score)) continue;
      if (best?.score === score) { tied = true; continue; }
      best = { mappingSignal: atom, score };
      tied = false;
    }
    if (!best || tied) return null;
    const adapter = { mappingSignal: best.mappingSignal, familyCount: families.size };
    cache.set(conversationId, adapter);
    if (diagnostics) {
      record("scope-adapter-found", {
        conversationId: context.conversationId,
        mappingScore: best.score,
      });
    }
    return adapter;
  };

  const restoreGraphFromScope = (context) => {
    const conversationId = conversationKey(context);
    const adapter = discoverScopeAdapter(context, null);
    if (!adapter) return null;
    let liveMapping;
    try {
      liveMapping = context.scope.get(adapter.mappingSignal, conversationId);
    } catch {
      return null;
    }
    const graph = createGraphState({
      id: conversationId,
      current_node: context.messageId,
      mapping: liveMapping,
    }, false);
    if (!graph) return null;
    storeGraph(graph);
    graph.scopeApplications.set(context.scope.node ?? context.scope, { mapping: liveMapping, revision: graph.revision });
    if (diagnostics) {
      record("graph-restored-from-scope", {
        conversationId: context.conversationId,
        mappingCount: Object.keys(graph.mapping).length,
      });
    }
    return graph;
  };

  const graphFor = (context) => {
    const graph = graphs.get(conversationKey(context));
    if (!graph) return context.scope ? restoreGraphFromScope(context) : null;
    graphs.delete(graph.conversationId);
    graphs.set(graph.conversationId, graph);
    return graph;
  };

  const hydrateGraph = (context, graph) => {
    const conversationId = conversationKey(context);
    if (!graph || graph.conversationId !== conversationId) return false;
    // Loading and native conversation operations own the live graph while busy.
    // This guard also covers reconciliation, not just arrow click handlers.
    if (conversationBusy(context)) return false;
    const adapter = discoverScopeAdapter(context, graph);
    if (!adapter) return false;
    let liveMapping;
    try {
      liveMapping = context.scope.get(adapter.mappingSignal, conversationId);
    } catch (error) {
      if (diagnostics) {
        diagnostics.scopeHydrationFailures++;
        record("scope-hydration-failed", { conversationId: context.conversationId, error: String(error) });
      }
      return false;
    }
    if (conversationKey(context) !== conversationId) return false;
    const scopeOwner = context.scope.node ?? context.scope;
    const applied = graph.scopeApplications.get(scopeOwner);
    if (applied && liveMapping === applied.mapping && applied.revision === graph.revision) return true;
    const merged = mergeMappings(graph.liveMapping ?? graph.batchMapping, liveMapping, graph.authoritative);
    graph.liveMapping = merged;
    graph.mapping = compactMapping(merged);
    if (!graph.authoritative) {
      // Read partial native state without writing cached pagination boundaries
      // back into AppScope. Older-page loading owns these links.
      graph.scopeApplications.set(scopeOwner, { mapping: liveMapping, revision: graph.revision });
      return true;
    }
    try {
      if (!ownsGraph(context, graph) || conversationBusy(context)) return false;
      context.scope.set(adapter.mappingSignal, conversationId, merged);
      graph.scopeApplications.set(scopeOwner, { mapping: merged, revision: graph.revision });
      if (diagnostics) {
        diagnostics.scopeHydrations++;
        record("scope-hydrated", {
          conversationId: context.conversationId,
          batchMappingCount: Object.keys(graph.batchMapping).length,
          liveMappingCount: Object.keys(liveMapping ?? {}).length,
          mergedMappingCount: Object.keys(merged).length,
        });
      }
      return true;
    } catch (error) {
      if (diagnostics) {
        diagnostics.scopeHydrationFailures++;
        record("scope-hydration-failed", { conversationId: context.conversationId, error: String(error) });
      }
      return false;
    }
  };

  const findUserActionRow = (bubble) => {
    let element = bubble.parentElement;
    for (let depth = 0; element && depth < 9; depth++, element = element.parentElement) {
      if (element.querySelectorAll(USER_BUBBLE).length !== 1) continue;
      const rows = element.querySelectorAll(".turn-action-controls");
      if (rows.length === 1) return rows[0];
    }
    return null;
  };

  const labels = (element, assistant = false) => ({
    previous: clientText(element, assistant ? CLIENT_MESSAGES.previousResponse : CLIENT_MESSAGES.previous),
    next: clientText(element, assistant ? CLIENT_MESSAGES.nextResponse : CLIENT_MESSAGES.next),
    group: clientText(element, CLIENT_MESSAGES.group),
  });

  const updateControlLabels = (controls, element, assistant = false) => {
    const text = labels(element, assistant);
    if (controls.getAttribute("aria-label") !== text.group) controls.setAttribute("aria-label", text.group);
    for (const [button, label] of [[controls.firstElementChild, text.previous], [controls.lastElementChild, text.next]]) {
      if (button.getAttribute("aria-label") !== label) button.setAttribute("aria-label", label);
    }
    updateControlIcon(controls.firstElementChild, -1);
    updateControlIcon(controls.lastElementChild, 1);
  };

  const updateControlIcon = (button, direction) => {
    const action = direction < 0 ? "previous" : "next";
    const reference = nativeArrowTemplate?.[action];
    const candidate = nativeIcons?.[action];
    const factory = candidate && !failedIconFactories.has(candidate) ? candidate : null;
    let origin = factory ?? reference?.querySelector("svg") ?? null;
    const className = reference?.className ?? nativeArrowButtonClass;
    if (button.className !== className) button.className = className;
    if (controlIcons.has(button) && controlIcons.get(button) === origin) return;
    let svg;
    if (factory) {
      try {
        svg = factory.createElement(document);
        if (svg?.namespaceURI !== "http://www.w3.org/2000/svg" || svg.localName !== "svg") {
          throw new Error("Invalid native icon");
        }
      } catch {
        svg = null;
        failedIconFactories.add(factory);
        origin = reference?.querySelector("svg") ?? null;
      }
    }
    if (!svg && origin?.nodeType === 1) svg = origin.cloneNode(true);
    if (svg) {
      svg.removeAttribute("id");
      button.replaceChildren(svg);
    } else {
      button.textContent = direction < 0 ? "<" : ">";
    }
    controlIcons.set(button, origin);
  };

  const createButton = (label, direction, action) => {
    const button = document.createElement("button");
    button.type = "button";
    button.setAttribute("aria-label", label);
    updateControlIcon(button, direction);
    button.addEventListener("click", action);
    return button;
  };

  const requestSwitch = async (context, currentMessageId, targetMessageId, element, isCurrent = () => true) => {
    if (!switcher) {
      await discoverRuntime();
      scanSwitcher();
    }
    if (!switcher) {
      warnOnce("switcher-missing", "The native branch switcher is not available.");
      return false;
    }
    const conversationId = conversationKey(context);
    if (!isCurrent() || conversationBusy(context)) return false;
    const graph = graphs.get(conversationId);
    if (!ownsGraph(context, graph) || !graph.mapping[currentMessageId] || !graph.mapping[targetMessageId]) return false;
    pendingConversations.add(conversationId);
    conversationErrors.delete(conversationId);
    if (diagnostics) {
      record("switch-requested", {
        conversationId: context.conversationId,
        currentMessageId,
        targetMessageId,
      });
    }
    schedule();
    try {
      await switcher(context.scope, context.conversationId, targetMessageId);
      if (diagnostics) record("switch-completed", { conversationId: context.conversationId, targetMessageId });
      return true;
    } catch (error) {
      const failureMessage = clientText(element, CLIENT_MESSAGES.failed);
      conversationErrors.set(conversationId, CLIENT_MESSAGES.failed);
      if (diagnostics) record("switch-failed", { conversationId: context.conversationId, targetMessageId, error: String(error) });
      warnOnce("switch-failed", failureMessage, { error: String(error) });
      return false;
    } finally {
      pendingConversations.delete(conversationId);
      schedule();
    }
  };

  const switchVersion = async (bubble, direction) => {
    if (!bubble?.isConnected) return;
    const context = readContext(bubble);
    if (!context || conversationBusy(context)) return;
    const graph = graphFor(context);
    if (!graph || !hydrateGraph(context, graph)) return;
    const ids = userVariants(graph, context.messageId);
    const index = ids.indexOf(context.messageId);
    const target = index < 0 ? null : ids[index + direction];
    if (!target) return;
    await requestSwitch(context, context.messageId, target, bubble);
  };

  const retainBusyControls = (controls, message, context, currentPass, busy) => {
    if (!busy || !controls || controls.dataset.conversationId !== conversationKey(context)) return false;
    updateControlLabels(controls, message, controls.matches(ASSISTANT_CONTROLS));
    controlMessages.set(controls, message);
    controls.dataset.messageId = context.messageId;
    controls.dataset.pass = String(currentPass);
    controls.setAttribute("aria-busy", "true");
    for (const button of controls.querySelectorAll("button")) button.disabled = true;
    return true;
  };

  const paintUserPagination = (bubble, context, graph, row, currentPass, busy, hydrated) => {
    const ids = userVariants(graph, context.messageId);
    const index = ids.indexOf(context.messageId);
    let controls = row.querySelector(CONTROLS);
    if (ids.length < 2 || index < 0) {
      if (retainBusyControls(controls, bubble, context, currentPass, busy)) return true;
      controls?.remove();
      return false;
    }
    if (!controls) {
      const text = labels(bubble);
      controls = document.createElement("span");
      controls.className = VERSION_GROUP_CLASS;
      controls.setAttribute("data-batch-edit-pagination", "");
      controls.setAttribute("role", "group");
      controls.setAttribute("aria-label", text.group);
      const previous = createButton(text.previous, -1, (event) => {
        event.preventDefault();
        event.stopPropagation();
        void switchVersion(controlMessages.get(controls), -1);
      });
      const counter = document.createElement("span");
      counter.setAttribute("aria-live", "polite");
      counter.setAttribute("aria-atomic", "true");
      const next = createButton(text.next, 1, (event) => {
        event.preventDefault();
        event.stopPropagation();
        void switchVersion(controlMessages.get(controls), 1);
      });
      controls.append(previous, counter, next);
    }
    controlMessages.set(controls, bubble);
    controls.dataset.pass = String(currentPass);
    controls.dataset.conversationId = graph.conversationId;
    controls.dataset.messageId = context.messageId;
    // Share the client's visibility and layout rules for this prompt's actions.
    if (row.lastElementChild !== controls) row.append(controls);
    const [previous, counter, next] = controls.children;
    updateControlLabels(controls, bubble);
    const caption = `${index + 1}/${ids.length}`;
    if (counter.textContent !== caption) counter.textContent = caption;
    previous.disabled = busy || !hydrated || index === 0;
    next.disabled = busy || !hydrated || index === ids.length - 1;
    controls.setAttribute("aria-busy", String(busy));
    const descriptor = conversationErrors.get(graph.conversationId);
    const error = descriptor ? clientText(bubble, descriptor) : "";
    counter.setAttribute("aria-label", error ? `${caption}. ${error}` : caption);
    return true;
  };

  const hideNativeVersions = () => {
    for (const button of document.querySelectorAll(".turn-action-controls button")) {
      if (nativeActionFor(button) === "versions") {
        if (button.getAttribute("data-batch-native-action") === "versions") continue;
        button.setAttribute("data-batch-native-action", "versions");
      } else if (button.getAttribute("data-batch-native-action") === "versions") {
        button.removeAttribute("data-batch-native-action");
      }
    }
  };

  const assistantActionRowFor = (message) => {
    const turn = message.closest("[data-talvt-turn-state]");
    let element = message.parentElement;
    for (let depth = 0; element && depth < 10; depth++, element = element.parentElement) {
      if (element.querySelectorAll(ASSISTANT_MESSAGE).length === 1) {
        const rows = [...element.querySelectorAll(".turn-action-controls")];
        const standalone = rows.find((row) => nativeButtonFor(row, "regenerate"));
        if (standalone) return standalone;
        // Newer clients put regenerate inside the assistant's action menu.
        const menuRows = rows.filter((row) =>
          nativeButtonFor(row, "more")?.getAttribute("aria-haspopup") === "menu");
        if (menuRows.length) return menuRows.length === 1 ? menuRows[0] : null;
      }
      if (element === turn) break;
    }
    return null;
  };

  const modelInfoFor = (context, graph) => {
    if (!ownsGraph(context, graph)) return null;
    const saved = graph.batchMapping?.[context.messageId]?.message;
    const live = graph.liveMapping?.[context.messageId]?.message;
    if ((live ?? saved)?.author?.role !== "assistant") return null;
    const metadata = { ...saved?.metadata, ...live?.metadata };
    const text = (value) => typeof value === "string" && value.trim() ? value.trim() : null;
    const modelSlug = text(metadata.model_slug) ?? text(metadata.resolved_model_slug);
    if (!modelSlug) return null;
    return { modelSlug, effort: text(metadata.thinking_effort) };
  };

  const modelCaptionFor = (info, scope) => {
    if (!info) return "";
    const { modelSlug } = info;
    const text = (value) => typeof value === "string" && value.trim() ? value.trim() : null;
    const effortKey = (value) => {
      const effort = text(value);
      return effort === "none" ? null : effort;
    };
    const join = (model, label) => !label || model.toLowerCase().endsWith(` ${label.toLowerCase()}`) ||
      model.toLowerCase() === label.toLowerCase() ? model : `${model} ${label}`;
    const prefix = (title) => /^gpt-/i.test(modelSlug) && /^\d/.test(title) ? `GPT-${title}` : title;
    const effort = effortKey(info.effort);
    let modelTitle = null;
    let effortLabel = null;
    try {
      // Read the client's existing Chat/Work catalogs; never fetch another catalog.
      const client = scope?.queryClient ?? scope?.node?.queryClient;
      const queries = client?.getQueryCache?.()?.getAll?.();
      for (const query of Array.isArray(queries) ? queries : []) {
        const catalog = query.state?.data;
        if (!catalog || typeof catalog !== "object") continue;
        const groups = [catalog, ...(Array.isArray(catalog.versionOptions) ? catalog.versionOptions : [])];
        for (const group of groups) {
          for (const option of Array.isArray(group?.options) ? group.options : []) {
            if (option?.slug !== info.modelSlug || effortKey(option.thinkingEffort) !== effort) continue;
            const model = text(option.selectedDisplayVersion);
            const label = text(option.selectedLabel);
            if (model && label) return join(prefix(model), label);
          }
        }
        const config = catalog.modelConfigBySlug?.[info.modelSlug];
        modelTitle ??= text(config?.title);
        const levels = config?.thinkingEfforts;
        const level = Array.isArray(levels) ? levels.find((entry) => effortKey(entry?.thinking_effort) === effort) : null;
        effortLabel ??= text(level?.short_label);
      }
    } catch {
      // A missing or changed catalog must not break the native menu or invent a mode.
    }
    if (!modelTitle) {
      const match = /^gpt-(\d+(?:[.-]\d+)*o?)(?:[-.](.+))?$/i.exec(modelSlug);
      if (match) {
        const version = match[1].replaceAll("-", ".").toLowerCase();
        const name = (match[2] ?? "").replace(/(?:^|-)wm$/i, "").split("-")
          .filter(Boolean).map((part) => part[0].toUpperCase() + part.slice(1)).join(" ");
        modelTitle = join(version, name);
      } else modelTitle = modelSlug;
    }
    modelTitle = prefix(modelTitle);
    if (effortLabel) return join(modelTitle, effortLabel);
    return effort ? `${modelTitle} (${effort})` : modelTitle;
  };

  const assistantMessageForMenu = (menu) => {
    const triggerId = menu.getAttribute("aria-labelledby");
    const trigger = triggerId ? document.getElementById(triggerId) : null;
    if (!trigger || nativeActionFor(trigger) !== "more" || trigger.getAttribute("aria-expanded") !== "true" ||
        (trigger.hasAttribute("aria-controls") && trigger.getAttribute("aria-controls") !== menu.id)) return null;
    const row = trigger.closest(".turn-action-controls");
    if (!row) return null;
    let element = row.parentElement;
    for (let depth = 0; element && depth < 10; depth++, element = element.parentElement) {
      const messages = element.querySelectorAll(ASSISTANT_MESSAGE);
      if (messages.length === 1 && assistantActionRowFor(messages[0]) === row) return messages[0];
    }
    return null;
  };

  const reconcileModelInfoMenus = () => {
    for (const menu of document.querySelectorAll('[role="menu"][aria-labelledby]')) {
      const message = assistantMessageForMenu(menu);
      const context = message ? readContext(message) : null;
      const graph = context ? graphFor(context) : null;
      const info = context ? modelInfoFor(context, graph) : null;
      let row = menu.querySelector(MODEL_INFO);
      if (!info) {
        row?.remove();
        continue;
      }
      if (!row) {
        row = document.createElement("div");
        row.setAttribute("data-message-model-info", "");
        row.setAttribute("role", "note");
        // Preserve the native date and actions, including their React handlers.
        menu.insertBefore(row, menu.children[1] ?? null);
      }
      row.dataset.conversationId = graph.conversationId;
      row.dataset.messageId = context.messageId;
      const caption = modelCaptionFor(info, context.scope);
      if (row.textContent !== caption) row.textContent = caption;
    }
  };

  const nativeAssistantPaginationFor = (row) => {
    if (!row) return null;
    for (const button of row.querySelectorAll("button")) {
      const pair = nativeArrowPair(button.parentElement);
      if (pair) return pair.wrapper;
    }
    return null;
  };

  const assistantPaginationMount = (row) => {
    const more = nativeButtonFor(row, "more");
    if (!more) return { mount: row, insertionPoint: null };
    let rowChild = more;
    while (rowChild.parentElement && rowChild.parentElement !== row) rowChild = rowChild.parentElement;
    if (rowChild.parentElement !== row) return { mount: row, insertionPoint: null };
    if (rowChild === more) return { mount: row, insertionPoint: more };
    const mount = rowChild;
    let insertionPoint = more;
    while (insertionPoint.parentElement && insertionPoint.parentElement !== mount) {
      insertionPoint = insertionPoint.parentElement;
    }
    return {
      mount,
      insertionPoint: insertionPoint.parentElement === mount ? insertionPoint : null,
    };
  };

  const switchAssistantVersion = async (message, direction) => {
    if (!message?.isConnected) return;
    const context = readContext(message);
    if (!context || conversationBusy(context)) return;
    const graph = graphFor(context);
    if (!graph || !hydrateGraph(context, graph)) return;
    const messageId = context.messageId;
    const ids = assistantVariants(graph, messageId);
    const index = ids.indexOf(messageId);
    const target = index < 0 ? null : ids[index + direction];
    if (!target) return;
    await requestSwitch(context, messageId, target, message);
  };

  const paintAssistantPagination = (message, context, graph, row, currentPass, activity, hydrated) => {
    const busy = activity !== false;
    const messageId = message.getAttribute("data-chatgpt-selection-message-id");
    if (!messageId) return false;
    const ids = assistantVariants(graph, messageId);
    const index = ids.indexOf(messageId);
    const native = nativeAssistantPaginationFor(row);
    let controls = row.querySelector(ASSISTANT_CONTROLS);
    if (native) {
      blockNativeAssistantButtons(native, message, activity === true, currentPass);
      // A partial or changing graph cannot establish that the native pair is spurious.
      if (activity !== true || !graph?.authoritative) {
        const phantom = hydrated && !!graph?.authoritative && ids.length < 2;
        if (phantom !== native.hasAttribute("data-batch-pagination-suppressed")) {
          native.toggleAttribute("data-batch-pagination-suppressed", phantom);
          if (diagnostics) record(phantom ? "phantom-assistant-pagination-suppressed" : "assistant-pagination-restored", { messageId });
        }
      }
      controls?.remove();
      return false;
    }
    if (ids.length < 2 || index < 0 || !context) {
      if (retainBusyControls(controls, message, context, currentPass, busy)) return true;
      controls?.remove();
      return false;
    }
    if (!controls) {
      const text = labels(message, true);
      controls = document.createElement("span");
      controls.className = VERSION_GROUP_CLASS;
      controls.setAttribute("data-batch-edit-pagination", "");
      controls.setAttribute("data-batch-assistant-pagination", "");
      controls.setAttribute("role", "group");
      controls.setAttribute("aria-label", text.group);
      const previous = createButton(text.previous, -1, (event) => {
        event.preventDefault();
        event.stopPropagation();
        void switchAssistantVersion(controlMessages.get(controls), -1);
      });
      const counter = document.createElement("span");
      counter.setAttribute("aria-live", "polite");
      counter.setAttribute("aria-atomic", "true");
      const next = createButton(text.next, 1, (event) => {
        event.preventDefault();
        event.stopPropagation();
        void switchAssistantVersion(controlMessages.get(controls), 1);
      });
      controls.append(previous, counter, next);
    }
    controlMessages.set(controls, message);
    controls.dataset.pass = String(currentPass);
    controls.dataset.conversationId = graph.conversationId;
    controls.dataset.messageId = messageId;
    const { mount, insertionPoint } = assistantPaginationMount(row);
    if (controls.parentElement !== mount || (insertionPoint && controls.nextElementSibling !== insertionPoint)) {
      mount.insertBefore(controls, insertionPoint);
    }
    const [previous, counter, next] = controls.children;
    updateControlLabels(controls, message, true);
    const caption = `${index + 1}/${ids.length}`;
    if (counter.textContent !== caption) counter.textContent = caption;
    previous.disabled = busy || !hydrated || index === 0;
    next.disabled = busy || !hydrated || index === ids.length - 1;
    controls.setAttribute("aria-busy", String(busy));
    const descriptor = conversationErrors.get(graph.conversationId);
    const error = descriptor ? clientText(message, descriptor) : "";
    counter.setAttribute("aria-label", error ? `${caption}. ${error}` : caption);
    return true;
  };

  const reconcileAssistantPagination = (currentPass) => {
    let painted = 0;
    for (const message of document.querySelectorAll(ASSISTANT_MESSAGE)) {
      if (!activeWorkspace(message)) continue;
      const messageId = message.getAttribute("data-chatgpt-selection-message-id");
      if (!messageId) continue;
      const context = readContext(message);
      if (!context) continue;
      watchConversationActivity(context, currentPass);
      const graph = graphFor(context);
      const activity = conversationActivity(context);
      if (!graph && activity === false) continue;
      const row = assistantActionRowFor(message);
      const hydrated = activity === false && hydrateGraph(context, graph);
      if (!row) continue;
      if (paintAssistantPagination(message, context, graph, row, currentPass, activity, hydrated)) {
        painted++;
      }
    }
    return painted;
  };

  const candidateSource = (value) => {
    try {
      return Function.prototype.toString.call(value);
    } catch {
      return "";
    }
  };

  const importedModuleId = (source, alias) => {
    const name = alias.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const imports = [...source.matchAll(new RegExp(
      `(?:^|[^$\\w])${name}\\s*=\\s*[$\\w]+\\(\\s*["']([^"']+)["']\\s*\\)`, "g",
    ))];
    const ids = new Set(imports.map((match) => match[1]));
    return ids.size === 1 ? ids.values().next().value : null;
  };
  // Inspect the loader once. Never invoke getters or keep module sources.
  const namespaceCache = new WeakMap();
  const namespaceNames = (loader) => {
    if (!loader) return null;
    if (namespaceCache.has(loader)) return namespaceCache.get(loader);
    let names = null;
    for (const [helper, { value }] of Object.entries(Object.getOwnPropertyDescriptors(loader))) {
      if (typeof value !== "function" || value.length < 2) continue;
      const getter = candidateSource(value).match(
        /\bget\s+([$\w]+)\s*\(\s*\)\s*\{([^{}]*)Object\.defineProperty\(\s*this\s*,\s*["']\1["']\s*,\s*\{\s*value\s*:/);
      if (!getter || !getter[2].includes(".__esModule") ||
          !/(?:\b8\s*&\s*[$\w]+|[$\w]+\s*&\s*8\b)/.test(getter[2])) continue;
      if (names) { names = null; break; }
      names = { helper, accessor: getter[1] };
    }
    namespaceCache.set(loader, names);
    return names;
  };

  const normalizeNamespaceReferences = (candidate, factory, inspect = text => text) => {
    const names = namespaceNames(candidate);
    const loader = factory.match(/^[^(]*\(\s*[$\w]+\s*,\s*[$\w]+\s*,\s*([$\w]+)\s*\)/)?.[1];
    if (!names || !loader) return inspect(factory);
    const imports = new Map();
    const declaration = /(?<![$\w.])([$\w]+)\s*=\s*([$\w]+)(?:\.([$\w]+))?\(\s*["']([^"']+)["']\s*(?:,\s*(\d+)\s*)?\)/g;
    for (const [, alias, owner, helper, id, mode] of factory.matchAll(declaration)) {
      const valid = owner === loader && helper === names.helper && mode === "8" && !imports.has(alias);
      imports.set(alias, valid ? id : null);
    }
    // Only rewrite temporary strings used by dependency discovery.
    const plain = factory.replace(declaration, (match, alias, owner, helper, id) =>
      imports.get(alias) === id ? alias + "=" + loader + "(" + JSON.stringify(id) + ")" : match);
    const unwrap = text => text.replace(/(?<![$\w.])([$\w]+)\.([$\w]+)(?=\.)/g, (match, alias, accessor) =>
      accessor === names.accessor && imports.get(alias) ? alias : match);
    return inspect(unwrap(plain), unwrap);
  };
  const importedExports = (candidate, source, alias) => {
    const id = importedModuleId(source, alias);
    return id === null ? null : candidate.c?.[id]?.exports;
  };

  const resolveNativeIcons = (candidate) => {
    const descriptors = { previous: CLIENT_MESSAGES.previousResponse, next: CLIENT_MESSAGES.nextResponse };
    const matches = { previous: new Set(), next: new Set() };
    for (const factory of Object.values(candidate?.m ?? {})) {
      const source = candidateSource(factory);
      if (!Object.values(descriptors).every(({ id }) => source.includes(id))) continue;
      for (const [action, { id }] of Object.entries(descriptors)) {
        const position = source.indexOf(id);
        const reference = source.slice(position, position + 700).match(
          /children\s*:\s*\(\s*0\s*,\s*[$\w]+\.jsx\s*\)\s*\(\s*([$\w]+)\.([$\w]+)\s*,/,
        );
        const icon = reference && importedExports(candidate, normalizeNamespaceReferences(candidate, source), reference[1])?.[reference[2]];
        if (typeof icon?.createElement === "function") matches[action].add(icon);
      }
    }
    if (matches.previous.size !== 1 || matches.next.size !== 1) return null;
    const icons = Object.fromEntries(Object.entries(matches).map(([action, values]) => [action, [...values][0]]));
    return icons.previous !== icons.next ? icons : null;
  };

  const scanNativeIcons = () => {
    if (nativeIcons || !runtime?.m || !runtime?.c) return;
    const size = `${Object.keys(runtime.m).length}:${Object.keys(runtime.c).length}`;
    if (size === nativeIconScanSize) return;
    nativeIconScanSize = size;
    nativeIcons = resolveNativeIcons(runtime);
  };

  // The full endpoint can be delegated. The initial response is still handled
  // by the loader itself, unlike callers that just request forceFull.
  const isHistoryLoaderSource = (source) => source.includes("forceFull") &&
    /(["'])\/conversations\/\{conversation_id\}\1/.test(source) &&
    source.includes("include_has_versions") &&
    (source.includes("initialResponse") || /(["'])\/conversation\/\{conversation_id\}\1/.test(source));

  const isCompleteHistory = (payload, expectedId) => {
    const mapping = payload?.mapping;
    if (!expectedId || !mapping || typeof mapping !== "object" || Array.isArray(mapping) ||
        String(payload.conversation_id ?? payload.id ?? "") !== expectedId ||
        (payload.current_node != null && (typeof payload.current_node !== "string" || !Object.hasOwn(mapping, payload.current_node)))) return false;
    let hasRoot = false;
    for (const id in mapping) {
      if (!Object.hasOwn(mapping, id)) continue;
      const node = mapping[id];
      if (id.startsWith("paginated-root:") || !node || typeof node !== "object" || !Array.isArray(node.children)) return false;
      if (node.parent === null) hasRoot = true;
      else if (typeof node.parent !== "string" || node.parent === id || !Object.hasOwn(mapping, node.parent)) return false;
      if (node.children.some(child => typeof child !== "string" || child === id || !Object.hasOwn(mapping, child))) return false;
    }
    return hasRoot;
  };

  const captureFullHistory = (payload, conversationId, scope, sequence = 0) => {
    const expectedId = conversationKey({ conversationId, scope });
    if (sequence && sequence < (graphs.get(expectedId)?.historySequence ?? 0)) return;
    if (!isCompleteHistory(payload, expectedId)) return;
    const graph = createGraphState(payload);
    if (!graph) return;
    graph.historySequence = sequence;
    storeGraph(graph);
    record("full-history-captured", { conversationId });
    schedule();
    return graph;
  };

  const wrapHistoryLoader = (original) => {
    if (historyLoaders.has(original)) return historyLoaders.get(original);
    const wrapped = function fullHistoryLoader(scope, conversationId, options) {
      if (!isShell() || options === null) {
        return Reflect.apply(original, this, arguments);
      }
      const loadId = conversationKey({ scope, conversationId });
      const args = [...arguments];
      args[2] = { ...options, forceFull: true };
      if (args[2].initialResponse?.mapping && !isCompleteHistory(args[2].initialResponse, loadId)) {
        // The native loader returns any mapping-shaped initialResponse before
        // checking forceFull. Do not let a provisional slice bypass full load.
        delete args[2].initialResponse;
      }
      const sequence = ++historySequence;
      historyLoads.set(loadId, (historyLoads.get(loadId) ?? 0) + 1);
      schedule();
      const finish = () => {
        const remaining = (historyLoads.get(loadId) ?? 1) - 1;
        if (remaining) historyLoads.set(loadId, remaining);
        else historyLoads.delete(loadId);
        schedule();
      };
      let result;
      try { result = Reflect.apply(original, this, args); }
      catch (error) { finish(); throw error; }
      if (diagnostics) diagnostics.fullHistoryLoads++;
      return result.then((payload) => {
        try {
          captureFullHistory(payload, String(conversationId), scope, sequence);
        } catch (error) {
          warnOnce("full-history-capture", "The full history could not be captured for version arrows.", {
            error: String(error),
          });
        }
        return payload;
      }).finally(finish);
    };
    historyLoaders.set(original, wrapped);
    return wrapped;
  };

  const wrapHistoryFactory = (factory, confirmLoader) => {
    if (wrappedHistoryFactories.has(factory)) return factory;
    const wrapped = function historyFactory(module, exports, require) {
      const localRequire = function (...args) { return Reflect.apply(require, this, args); };
      Object.setPrototypeOf(localRequire, require);
      localRequire.d = function (target, getters, values) {
        if (target !== exports) return require.d(target, getters, values);
        const nextGetters = { ...getters };
        const nextValues = { ...values };
        for (const [name, getter] of Object.entries(getters ?? {})) {
          let initialized = false;
          let previous;
          let replacement;
          nextGetters[name] = function historyExport() {
            // Native exports may be declared before a const/let binding exists.
            // Read them only when their consumer does, not during registration.
            const candidate = Reflect.apply(getter, this, arguments);
            if (initialized && candidate === previous) return replacement;
            initialized = true;
            previous = candidate;
            replacement = candidate;
            if (typeof candidate === "function" && isHistoryLoaderSource(candidateSource(candidate))) {
              replacement = wrapHistoryLoader(candidate);
              confirmLoader();
              record("full-history-loader-installed", { exportName: name });
            }
            return replacement;
          };
        }
        for (const [name, candidate] of Object.entries(values ?? {})) {
          if (typeof candidate === "function" && isHistoryLoaderSource(candidateSource(candidate))) {
            nextValues[name] = wrapHistoryLoader(candidate);
            confirmLoader();
          }
        }
        return require.d(target, nextGetters, nextValues);
      };
      return Reflect.apply(factory, this, [module, exports, localRequire]);
    };
    wrappedHistoryFactories.add(wrapped);
    return wrapped;
  };

  const installHistoryFactories = (factories, cache, confirmLoader) => {
    for (const moduleId in factories) {
      if (!Object.hasOwn(factories, moduleId)) continue;
      const factory = factories[moduleId];
      if (typeof factory !== "function" || wrappedHistoryFactories.has(factory) || !isHistoryLoaderSource(candidateSource(factory))) continue;
      if (cache?.[moduleId]) {
        warnOnce("full-history-late", "The history loader was already initialized. Reload with the updated extension to enable full history.");
        continue;
      }
      factories[moduleId] = wrapHistoryFactory(factory, confirmLoader);
    }
  };

  const watchFactoryImports = (candidate, install) => {
    if (typeof candidate.ir !== "function") return () => {};
    let watch = factoryImportWatches.get(candidate);
    if (!watch) {
      const original = candidate.ir;
      const listeners = new Set();
      const imported = function watchImportedFactories() {
        return Reflect.apply(original, this, arguments).then((chunk) => {
          // New runtimes register lazy chunks with a closed-over function,
          // bypassing require.C. Inspect their module table before registration.
          for (const listener of listeners) listener(chunk?.__webpack_modules__);
          return chunk;
        });
      };
      watch = { original, imported, listeners };
      factoryImportWatches.set(candidate, watch);
      candidate.ir = imported;
    }
    watch.listeners.add(install);
    return () => {
      watch.listeners.delete(install);
      if (watch.listeners.size) return;
      if (candidate.ir === watch.imported) candidate.ir = watch.original;
      factoryImportWatches.delete(candidate);
    };
  };

  const installFullHistory = (candidate) => {
    if (!isShell() || typeof candidate?.C !== "function" || typeof candidate.d !== "function") return false;
    let confirmed = false;
    let releaseImport = () => {};
    const original = candidate.C;
    const register = function registerHistory(chunk) {
      if (!confirmed) installHistoryFactories(chunk?.__webpack_modules__, candidate.c, confirmLoader);
      else if (candidate.C === register) candidate.C = original;
      return Reflect.apply(original, this, arguments);
    };
    const confirmLoader = () => {
      confirmed = true;
      releaseImport();
      if (candidate.C === register) candidate.C = original;
      if (historyRegistration?.register === register) historyRegistration = null;
    };
    candidate.C = register;
    releaseImport = watchFactoryImports(candidate, (factories) => {
      if (!confirmed) installHistoryFactories(factories, candidate.c, confirmLoader);
    });
    historyRegistration = { candidate, original, register, releaseImport };
    installHistoryFactories(candidate.m, candidate.c, confirmLoader);
    return true;
  };

  const scanConversationActivity = () => {
    if (activityAdapter || !switcher) return;
    // Follow the signals used by this exact native selector, rather than
    // guessing busy state from DOM changes or initializing other modules.
    try {
      const originalSelector = candidateSource(switcher).replace(/\s+/g, "");
      // A barrel can re-export the same selector but its local variable names
      // belong to a different closure. Resolve dependencies only in the factory
      // that actually defines this function, not the first export encountered.
      const definingFactory = switcherModuleIds.map(id => candidateSource(runtime.m?.[id]))
        .find(source => source.replace(/\s+/g, "").includes(originalSelector));
      if (!definingFactory) return;
      const [factory, selectorSource] = normalizeNamespaceReferences(runtime, definingFactory,
        (text, unwrap) => [text, unwrap ? unwrap(originalSelector) : originalSelector]);
      const matches = [];
      for (const guard of selectorSource.matchAll(/\bif\(([^{};]+)\)\{?return\b/g)) {
        const parts = guard[1].split("||");
        const reads = parts.map((part) => part.match(/^([$\w]+)\.get\(([$\w]+)\.([$\w]+),([$\w]+)\)$/)).filter(Boolean);
        // Minifiers emit either (0, state.active)(...) or state.active(...).
        // Normalize only that call prefix; retain the same signal/owner checks.
        const active = parts.map((part) => part
          .replace(/^\(0,([$\w]+\.[$\w]+)\)\(/, "$1(")
          .match(/^([$\w]+)\.([$\w]+)\(([$\w]+)\.get\(\1\.([$\w]+),([$\w]+)\)\)$/)).filter(Boolean);
        for (const read of reads) for (const status of active) {
          if (read[1] !== status[3] || read[2] !== status[1] || read[4] !== status[5]) continue;
          const state = factory && importedExports(runtime, factory, read[2]);
          const busySignal = state?.[read[3]], statusSignal = state?.[status[4]], classify = state?.[status[2]];
          if (busySignal?.kind !== "readable-family" || statusSignal?.kind !== "readable-family" ||
              typeof classify !== "function") continue;
          if (!matches.some((item) => item.busySignal === busySignal && item.statusSignal === statusSignal && item.classify === classify)) {
            matches.push({ busySignal, statusSignal, classify });
          }
        }
      }
      if (matches.length === 1) {
        const { busySignal, statusSignal, classify } = matches[0];
        activityAdapter = {
          read(scope, id) {
            const switching = scope.get(busySignal, id);
            const active = classify(scope.get(statusSignal, id));
            return typeof switching === "boolean" && typeof active === "boolean" ? switching || active : null;
          },
        };
        schedule();
        return;
      }
    } catch {
      // A lazily registered module may still have uninitialized export bindings.
    }
    warnOnce("activity-missing", "The native conversation activity signals could not be identified yet.");
  };

  const scanSwitcher = () => {
    if (switcher) { scanConversationActivity(); return switcher; }
    if (!runtime?.c) return null;
    if (diagnostics) diagnostics.switcherScans++;
    const hits = [];
    const seen = new Map();
    for (const [moduleId, module] of Object.entries(runtime.c)) {
      const exports = module?.exports;
      if (!exports || (typeof exports !== "object" && typeof exports !== "function")) continue;
      let keys;
      try {
        keys = Object.keys(exports);
      } catch {
        continue;
      }
      for (const exportName of keys) {
        let candidate;
        try {
          candidate = exports[exportName];
        } catch {
          continue;
        }
        if (typeof candidate !== "function") continue;
        const source = candidateSource(candidate);
        if (source.includes("current_node_id") && source.includes("/conversation/{conversation_id}")) {
          const existing = seen.get(candidate);
          if (existing) { existing.moduleIds.add(moduleId); continue; }
          const hit = { moduleId, exportName, candidate, moduleIds: new Set([moduleId]) };
          seen.set(candidate, hit);
          hits.push(hit);
        }
      }
    }
    if (hits.length === 1) {
      switcher = hits[0].candidate;
      switcherModuleIds = [...hits[0].moduleIds];
      scanConversationActivity();
      const switcherDetails = { moduleId: hits[0].moduleId, exportName: hits[0].exportName };
      if (diagnostics) {
        diagnostics.switcher = switcherDetails;
        record("switcher-found", switcherDetails);
      }
      schedule();
    } else if (hits.length > 1) {
      warnOnce("switcher-ambiguous", "More than one native branch switcher matched the required behavior.", {
        candidates: hits.map(({ moduleId, exportName }) => ({ moduleId, exportName })),
      });
    }
    return switcher;
  };

  // Work prompt editing shares this adapter's ownership and busy checks.
  const createWorkEditor = () => {
    const wrappedFactories = new WeakSet();
    const originalFactories = new WeakMap();
    const builders = new WeakMap();
    const callbacks = new Map();
    const nativeEdits = new WeakMap();
    let draftSignal = null;
    const disabledButtons = new Map();
    const guardedButtons = new WeakSet();
    const warnings = new Set();
    let runtime = null;
    let services = {
      readUserContext: (element) => readContext(element, "user-message"),
      conversationKey,
      conversationBusy,
      schedule,
    };
    let registration = null;
    let native = null;
    let factoryScan = null;
    let editImport = null;
    let editImportFailed = false;
    let disposed = false;
    let actionsInstalled = false;
    let messageUiInstalled = false;

    const sourceOf = (fn) => typeof fn === "function" ? Function.prototype.toString.call(originalFactories.get(fn) ?? fn) : "";
    const warn = (message) => {
      if (warnings.has(message)) return;
      warnings.add(message);
      console.warn(`[Version Arrows][Work edit] ${message}`);
    };
    const escape = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    // Turn data before the action fields can contain nested objects.
    const isBuilder = (source) => source.includes("renderedTurns") &&
      /\bisReadOnly:[^{}]*isWorkConversation:[^{}]*onEditUserMessage:[^{}]*timestampSeparatorAtMs:/.test(source);

    const findEditFactory = (factories, inspectSource) => {
      let match = null;
      for (const id in factories) {
        if (!Object.hasOwn(factories, id)) continue;
        const factory = factories[id];
        const source = sourceOf(factory);
        inspectSource?.(source);
        if (!source.includes("edit_message_unsupported_conversation") || !source.includes("userCompletionMessages:")) continue;
        if (match) return null;
        match = factory;
      }
      return match;
    };

    const readEditReferences = (factory, candidate = runtime) => {
      if (!factory) return null;
      const source = normalizeNamespaceReferences(candidate, sourceOf(factory));
      if (source.includes("editChatGptUserMessage:") && source.includes("promptEdit:")) {
        // The native editor now lives in its own lazy module. Read its imports,
        // keeping the native request resolver instead of reconstructing it.
        const edit = source.replace(/\(0,([$\w]+\.[$\w]+)\)\(/g, "$1(");
        const ref = (pattern) => {
          const matches = [...edit.matchAll(new RegExp(pattern, "g"))];
          if (matches.length !== 1) throw new Error("native edit reference changed");
          const [, alias, name] = matches[0];
          const id = importedModuleId(source, alias);
          if (id === null) throw new Error("native edit import changed");
          return [id, name];
        };
        try {
          return {
            origin: ref('=[$\\w]+\\.get\\(([$\\w]+)\\.([$\\w]+),[$\\w]+\\),[$\\w]+=null=='),
            target: ref('get\\(([$\\w]+)\\.([$\\w]+),\\{conversationId:[$\\w]+,messageId:[$\\w]+\\}\\);if\\(null=='),
            build: ref('([$\\w]+)\\.([$\\w]+)\\(\\{(?=[^{}]*\\bmessage:[$\\w]+\\.message)(?=[^{}]*\\bprompt:)(?=[^{}]*\\bsystemHints:)'),
            resolveHints: ref('([$\\w]+)\\.([$\\w]+)\\([$\\w]+\\.message,[$\\w]+\\.get,[$\\w]+\\)'),
            attachments: ref('([$\\w]+)\\.([$\\w]+)\\([$\\w]+\\.message\\.metadata\\)'),
            currentNode: ref('function [$\\w]+\\(\\)\\{return [$\\w]+\\.get\\(([$\\w]+)\\.([$\\w]+),[$\\w]+\\)\\}'),
            busy: ref('if\\([$\\w]+\\.get\\(([$\\w]+)\\.([$\\w]+),[$\\w]+\\)\\|\\|![$\\w]+\\.get'),
            status: ref('![$\\w]+\\.[$\\w]+\\([$\\w]+\\.get\\(([$\\w]+)\\.([$\\w]+),[$\\w]+\\)\\)'),
            classify: ref('!([$\\w]+)\\.([$\\w]+)\\([$\\w]+\\.get'),
            workTask: ref('\\.session\\$\\)\\|\\|null!=[$\\w]+\\.get\\(([$\\w]+)\\.([$\\w]+),[$\\w]+\\)'),
            requestContext: ref('let [$\\w]+=([$\\w]+)\\.([$\\w]+)\\([$\\w]+\\.get,[$\\w]+\\),[$\\w]+=[$\\w]+\\.request\\.current'),
            submit: ref('await ([$\\w]+)\\.([$\\w]+)\\([$\\w]+,\\{(?=[^{}]*\\bisSubmissionCurrent:)(?=[^{}]*\\buserCompletionMessages:)'),
          };
        } catch { return null; }
      }
      const marker = source.search(/["']edit_message_unsupported_conversation["']/);
      if (marker < 0) return null;
      // Delimit the edit flow by the busy check and its matching cleanup.
      // The handler can be declared, inlined or compiled as an arrow.
      const guards = [...source.slice(0, marker).matchAll(
        /\bif\(([$\w]+)\.get\(([$\w]+)\.([$\w]+),([$\w]+)\)\)\s*throw new [$\w]+\.[$\w]+\(["']edit_message_busy["']/g,
      )];
      const guard = guards.at(-1);
      if (!guard) return null;
      const [, scopeName, busyAlias, busyName, idName] = guard;
      const cleanup = new RegExp(
        `\\}\\s*finally\\s*\\{\\s*${escape(scopeName)}\\.set\\(${escape(busyAlias)}\\.${escape(busyName)},${escape(idName)},(?:!1|false)\\);?\\s*\\}`,
      );
      const tail = source.slice(marker).match(cleanup);
      if (!tail) return null;
      const edit = source.slice(guard.index, marker + tail.index + tail[0].length);
      const importedRef = (alias, name) => {
        const id = importedModuleId(source, alias);
        if (id === null) throw new Error("native edit import changed");
        return [id, name];
      };
      const ref = (pattern) => {
        const matches = [...edit.matchAll(new RegExp(pattern, "g"))];
        if (matches.length !== 1) throw new Error("native edit reference changed");
        const [, alias, name] = matches[0];
        return importedRef(alias, name);
      };
      try {
        const busy = importedRef(busyAlias, busyName);
        const origin = ref('let [$\\w]+=[$\\w]+\\.get\\(([$\\w]+)\\.([$\\w]+),[$\\w]+\\);if\\("tpp"===');
        const target = ref('let [$\\w]+=[$\\w]+\\.get\\(([$\\w]+)\\.([$\\w]+),\\{conversationId:[$\\w]+,messageId:[$\\w]+\\}\\);if\\(null==');
        const build = ref('\\(0,([$\\w]+)\\.([$\\w]+)\\)\\(\\{message:[$\\w]+\\.message,prompt:');
        const resolveHints = edit.includes("inlineSystemHints:") ?
          ref('\\(0,([$\\w]+)\\.([$\\w]+)\\)\\([$\\w]+\\.message,[$\\w]+\\.get,[$\\w]+\\)') : null;
        const attachments = ref('\\(0,([$\\w]+)\\.([$\\w]+)\\)\\([$\\w]+\\.message\\.metadata\\)');
        const currentNode = ref('isRequestCurrent:\\(\\)=>[$\\w]+\\.get\\(([$\\w]+)\\.([$\\w]+),[$\\w]+\\)===');
        const status = ref('!\\(0,[$\\w]+\\.[$\\w]+\\)\\([$\\w]+\\.get\\(([$\\w]+)\\.([$\\w]+),[$\\w]+\\)\\)');
        const classify = ref('!\\(0,([$\\w]+)\\.([$\\w]+)\\)\\([$\\w]+\\.get');
        const workTask = ref('null==[$\\w]+\\.get\\(([$\\w]+)\\.([$\\w]+),[$\\w]+\\)&&');
        const requestName = edit.match(/let [$\w]+=([$\w]+)\([$\w]+\.get,[$\w]+\),[$\w]+=[$\w]+\.request\.current/)?.[1];
        const requestBody = requestName && source.match(new RegExp(
          `function ${escape(requestName)}\\([^)]*\\)\\{let [$\\w]+=[$\\w]+\\(([$\\w]+)\\.([$\\w]+),[$\\w]+\\),[$\\w]+=[$\\w]+\\(([$\\w]+)\\.([$\\w]+),[$\\w]+\\);return null==[$\\w]+\\.request\\.current&&null!=[$\\w]+\\?[$\\w]+\\(\\1\\.\\2,[$\\w]+\\):[$\\w]+\\}`,
        ));
        if (!requestBody) return null;
        const requestState = importedRef(requestBody[1], requestBody[2]);
        const savedId = importedRef(requestBody[3], requestBody[4]);
        const submit = ref('\\(0,([$\\w]+)\\.([$\\w]+)\\)\\([$\\w]+,\\{(?=[^{}]*\\bisSubmissionCurrent:)(?=[^{}]*\\buserCompletionMessages:)');
        return { busy, origin, target, build, resolveHints, attachments, currentNode, status, classify, workTask, requestState, savedId, submit };
      } catch { return null; }
    };

    const bindEditReferences = (cache, references) => {
      if (!references) return null;
      const bound = { resolveHints: null };
      try {
        for (const key in references) {
          const ref = references[key];
          if (!ref) continue;
          const [id, name] = ref;
          const value = cache[id]?.exports?.[name];
          const callable = key === "build" || key === "attachments" || key === "classify" || key === "submit" || key === "resolveHints" || key === "requestContext";
          if (!value || typeof value !== (callable ? "function" : "object")) return null;
          bound[key] = value;
        }
      } catch { return null; }
      return bound;
    };
    const resolveNative = (candidate) => bindEditReferences(candidate?.c, readEditReferences(findEditFactory(candidate?.m), candidate));

    // Work can initialize the target selector only when the user opens the editor.
    const bindPendingEdit = () => {
      if (!native && !disposed && factoryScan?.references) {
        native = bindEditReferences(runtime.c, factoryScan.references);
        if (native) factoryScan = null;
      }
      return native;
    };

    const discoverNative = () => {
      if (native || !runtime) return native;
      if (factoryScan?.pendingTarget && factoryScan.table.deref() === runtime.m)
        return bindPendingEdit();
      const { m: factories, c: cache } = runtime;
      const factoryCount = Object.keys(factories).length;
      if (factoryScan?.table.deref() !== factories || factoryScan.count !== factoryCount) {
        // Keep only module IDs and export names, never module source text.
        const imports = [];
        const drafts = [];
        const references = readEditReferences(findEditFactory(factories, (source) => {
          if (!source.includes("editChatGptUserMessage")) return;
          if (source.includes("attachmentDraft:") && source.includes("promptEdit:")) {
            // Follow the draft read used by the native editor in this same factory.
            const text = normalizeNamespaceReferences(runtime, source);
            for (const [,, alias, name] of text.matchAll(
              /(?:^|[,; ])([$\w]+)=[$\w]+\.get\(([$\w]+)\.([$\w]+),[$\w]+\)(?=[\s\S]{0,900}attachmentDraft:\1\?\.attachments)/g)) {
              const id = importedModuleId(text, alias);
              if (id) drafts.push([id, name]);
            }
          }
          if (editImport) return;
          const match = source.match(/\b[$\w]+\.e\((\d+)\)\.then\(\(\)=>[$\w]+\(["']([^"']+)["']\)\)\.then\([$\w]+=>\{let\{editChatGptUserMessage:/);
          if (match) imports.push([Number(match[1]), match[2]]);
        }));
        const lazy = !references && imports.length === 1 ? imports[0] : null;
        factoryScan = { table: new WeakRef(factories), count: factoryCount, references, lazy, draft: drafts.length === 1 ? drafts[0] : null };
      }
      const [draftId, field] = factoryScan.draft ?? [];
      const signal = draftId && cache[draftId]?.exports?.[field];
      draftSignal = signal?.kind === "readable-family" ? signal : null;
      if (bindPendingEdit()) return native;
      const refs = factoryScan.references;
      const targetId = refs?.target?.[0];
      if (targetId && !cache[targetId] && typeof factories[targetId] === "function" &&
          refs.resolveHints?.[0] === targetId) {
        factoryScan.pendingTarget = !!bindEditReferences(cache, { ...refs, target: null, resolveHints: null });
      }
      return null;
    };

    const loadNativeEdit = () => {
      if (disposed || editImportFailed) return null;
      if (editImport) return editImport;
      const lazy = factoryScan?.lazy;
      if (!lazy || typeof runtime?.e !== "function" || typeof runtime !== "function") return null;
      editImport = Promise.resolve().then(() => runtime.e(lazy[0])).then(() => {
        if (stopped || disposed) return;
        runtime(lazy[1]);
        factoryScan = null;
        if (!discoverNative() && !factoryScan?.pendingTarget) throw new Error("The native Work editor dependencies are unavailable.");
        services.schedule();
      }).catch((error) => { editImportFailed = true; warn(String(error)); });
      return editImport;
    };

    const targetContext = (conversationId, messageId) => {
      const contexts = [];
      for (const element of document.querySelectorAll('[data-user-message-bubble], textarea, [contenteditable="true"]')) {
        if (!element.isConnected || !element.getClientRects().length || element.closest('[hidden], [aria-hidden="true"]')) continue;
        let context = services.readUserContext(element);
        // ProseMirror owns the editable DOM, not React. The nearest React-owned
        // container carries the same user-message context as the native editor.
        for (let host = element.parentElement, depth = 0; !context && host && depth < 8; host = host.parentElement, depth++) {
          context = services.readUserContext(host);
        }
        if (context?.conversationId !== conversationId || context.messageId !== messageId) continue;
        if (!contexts.some((other) => (other.scope.node ?? other.scope) === (context.scope.node ?? context.scope))) contexts.push(context);
      }
      if (contexts.length !== 1) throw new Error("The edited message is no longer available.");
      const context = contexts[0];
      const pageId = location.pathname.match(/\/c\/([^/]+)/)?.[1];
      if (!pageId || services.conversationKey(context) !== pageId) throw new Error("The active conversation changed.");
      return context;
    };
    const sameHints = (left, right) => Array.isArray(left) && left.length === right.length &&
      left.every((hint, index) => hint === right[index]);

    const sameTarget = (left, right) => left && left.message === right.message &&
      left.parentMessageId === right.parentMessageId &&
      left.selectedModel?.slug === right.selectedModel?.slug &&
      left.selectedModel?.thinkingEffort === right.selectedModel?.thinkingEffort;

    const performEdit = async (conversationId, messageId, prompt, renderFormat, inlineSystemHints, draftCurrent) => {
      if (!native && editImport) await editImport;
      if (disposed) throw new Error("The Work editor has stopped.");
      if (!bindPendingEdit()) throw new Error("The native Work editor dependencies are unavailable.");
      const context = targetContext(conversationId, messageId);
      const { scope } = context;
      const key = { conversationId, messageId };
      if (scope.get(native.origin, conversationId) !== "tpp") throw new Error("This is not a Work conversation.");
      if (services.conversationBusy(context)) throw new Error("The conversation is busy.");
      const target = scope.get(native.target, key);
      if (!target || target.message?.author?.role !== "user" || typeof target.parentMessageId !== "string") {
        throw new Error("The user message could not be edited.");
      }
      const text = prompt.trim();
      const hintsFor = (value) => native.resolveHints ?
        native.resolveHints(value.message, scope.get, inlineSystemHints) : value.systemHints;
      const systemHints = hintsFor(target);
      if (!Array.isArray(systemHints)) throw new Error("The edited message's system hints are unavailable.");
      const completion = native.build({ message: target.message, prompt: text, renderFormat, systemHints,
        ...(native.resolveHints ? { inlineSystemHints } : {}) });
      const attachments = native.attachments(completion.message.metadata);
      const content = completion.message.content;
      const hasMedia = content.content_type === "multimodal_text" && content.parts.some((part) => typeof part !== "string");
      if (!text && !attachments.length && !hasMedia) throw new Error("The edited message cannot be empty.");
      const sessionFor = () => {
        if (native.requestContext) return native.requestContext(scope.get, conversationId);
        const state = scope.get(native.requestState, conversationId);
        const serverId = scope.get(native.savedId, conversationId);
        return state.request.current == null && serverId != null ? scope.get(native.requestState, serverId) : state;
      };
      const session = sessionFor();
      const request = session.request.current;
      const isCurrent = () => {
        try {
          const fresh = targetContext(conversationId, messageId);
          const currentTarget = scope.get(native.target, key);
          return (fresh.scope.node ?? fresh.scope) === (scope.node ?? scope) &&
            scope.get(native.origin, conversationId) === "tpp" &&
            (!draftCurrent || draftCurrent()) && sessionFor().request.current === request && sameTarget(currentTarget, target) &&
            sameHints(hintsFor(currentTarget), systemHints) &&
            !native.classify(scope.get(native.status, conversationId));
        } catch { return false; }
      };
      scope.set(native.busy, conversationId, true);
      services.schedule();
      try {
        if (request != null && scope.get(session.session$) == null && scope.get(native.workTask, conversationId) == null) {
          await request.stop();
          await request.closed;
        }
        if (!isCurrent()) throw new Error("The edited message or active response changed.");
        await native.submit(scope, {
          userInitiated: true,
          isSubmissionCurrent: isCurrent,
          isRequestCurrent: () => scope.get(native.currentNode, conversationId) === completion.message.id,
          attachments, conversationId, isTemporaryChat: false,
          model: target.selectedModel.slug, parentMessageId: target.parentMessageId,
          prompt: text, systemHints, thinkingEffort: target.selectedModel.thinkingEffort,
          userCompletionMessages: completion,
        });
      } finally {
        scope.set(native.busy, conversationId, false);
        services.schedule();
      }
    };

    const wrapBuilder = (builder) => {
      if (builders.has(builder)) return builders.get(builder);
      const wrapped = function workMessageActions(input) {
        if (input?.isWorkConversation !== true || input.isReadOnly || input.isTemporaryChat ||
            input.sharedConversationLastMessageId != null || input.onEditWorkFollowup != null ||
            typeof input.conversationId !== "string") return Reflect.apply(builder, this, arguments);
        if (!discoverNative() && !factoryScan?.pendingTarget && !loadNativeEdit()) {
          warn("The native Work edit dependencies could not be identified; editing was left unchanged.");
          return Reflect.apply(builder, this, arguments);
        }
        const id = input.conversationId;
        const original = input.onEditUserMessage;
        if (typeof original === "function") {
          if (draftSignal && nativeEdits.get(original)?.id !== id) {
            // Keep the native file editor and unknown edit shapes intact.
            const send = async function (edit) {
              if (!edit?.turnId || !edit.messageId || typeof edit.prompt !== "string" || arguments.length !== 1)
                return Reflect.apply(original, this, arguments);
              if (!native && editImport) await editImport;
              if (!bindPendingEdit() || !draftSignal) return Reflect.apply(original, this, arguments);
              const { scope } = targetContext(id, edit.messageId);
              const current = () => scope.get(draftSignal, edit.turnId);
              const draft = current();
              const files = draft?.attachments;
              if (!draft || (files && (files.files?.length !== 0 || files.removedIds?.length !== 0)))
                return Reflect.apply(original, this, arguments);
              return performEdit(id, edit.messageId, edit.prompt, edit.renderFormat, edit.inlineSystemHints,
                () => current() === draft);
            };
            nativeEdits.set(original, { id, send });
          }
          return Reflect.apply(builder, this, arguments);
        }
        if (!callbacks.has(id)) {
          callbacks.set(id, (messageId, prompt, format, hints) => {
            if (messageId && typeof messageId === "object") {
              const edit = messageId;
              return performEdit(id, edit.messageId, edit.prompt, edit.renderFormat, edit.inlineSystemHints);
            }
            return performEdit(id, messageId, prompt, format, hints);
          });
          if (callbacks.size > 4) callbacks.delete(callbacks.keys().next().value);
        }
        return Reflect.apply(builder, this, [{ ...input, onEditUserMessage: callbacks.get(id) }]);
      };
      builders.set(builder, wrapped);
      return wrapped;
    };
    const wrapFactory = (factory) => {
      const wrapped = function workActionsFactory(module, exports, require) {
        const localRequire = function () { return Reflect.apply(require, this, arguments); };
        Object.assign(localRequire, require);
        localRequire.d = (target, getters, values) => require.d(target, Object.fromEntries(
          Object.entries(getters ?? {}).map(([name, get]) => [name, () => {
            const value = get();
            return isBuilder(sourceOf(value)) ? wrapBuilder(value) : value;
          }]),
        ), values);
        return factory(module, exports, localRequire);
      };
      wrappedFactories.add(wrapped);
      originalFactories.set(wrapped, factory);
      return wrapped;
    };
    const wrapMessageUiFactory = (factory) => {
      // Only this message UI module receives the JSX facade. Other modules keep their
      // original runtime; no message, draft or Work-origin state is rewritten.
      const wrapped = function workMessageUiFactory(module, exports, require) {
        const imports = new WeakMap();
        const messageComponents = new WeakMap();
        const exportedItems = new WeakMap();
        let editing = null;
        const restoreUserEdit = (props) => {
          if (props?.isWorkConversation !== true || props.isReadOnly || props.isTemporaryChat ||
              props.conversationType !== "primary" || props.item?.type !== "user-message" || props.item.isToolOutput ||
              !Object.hasOwn(props, "onEditUserMessage") || props.onEditWorkFollowup != null) return props;
          const original = props.onEditUserMessage;
          const route = nativeEdits.get(original);
          const send = original == null ? callbacks.get(props.conversationId) :
            route && route.id === props.conversationId ? route.send : null;
          return send ? { ...props, onEditUserMessage: send } : props;
        };
        const adaptItemExport = (value) => {
          if (typeof value !== "function") return value;
          if (exportedItems.has(value)) return exportedItems.get(value);
          const next = function workMessageItem(...args) {
            args[0] = restoreUserEdit(args[0]);
            return Reflect.apply(value, this, args);
          };
          exportedItems.set(value, next);
          return next;
        };
        const restoreEdit = (props) => editing && props?.message === editing.item.message &&
          props.turnId === editing.turnId && Object.hasOwn(props, "onEditMessage") && props.onEditMessage == null &&
          props.followupEdit == null ? { ...props, onEditMessage: editing.onEditMessage } : props;
        const wrapComponent = (component) => {
          if (messageComponents.has(component)) return messageComponents.get(component);
          const wrapped = function workUserMessage(props) {
            const previous = editing;
            editing = props.isWorkConversation === true && !props.isReadOnly && !props.isTemporaryChat &&
              props.item?.type === "user-message" && !props.item.isToolOutput &&
              callbacks.has(props.conversationId) && typeof props.onEditMessage === "function" ? props : null;
            try { return Reflect.apply(component, this, arguments); }
            finally { editing = previous; }
          };
          messageComponents.set(component, wrapped);
          return wrapped;
        };
        const wrapJsx = (jsx) => function workMessageElement(type, props, key) {
          // New turn rows filter this callback before the user-message component.
          // Only route eligible primary Work messages belonging to this conversation.
          props = restoreUserEdit(props);
          // The page has both a direct bubble and a presentation wrapper that
          // forwards userMessageProps. Preserve the callback at either boundary.
          let next = restoreEdit(props);
          if (next?.userMessageProps) {
            const userMessageProps = restoreEdit(next.userMessageProps);
            if (userMessageProps !== next.userMessageProps) next = { ...next, userMessageProps };
          }
          if (typeof type === "function" && props?.isWorkConversation === true && props.item?.type === "user-message" &&
              Object.hasOwn(props, "isWorkConversation") && Object.hasOwn(props, "onEditMessage")) type = wrapComponent(type);
          return Reflect.apply(jsx, this, [type, next, key]);
        };
        const localRequire = function () {
          const value = Reflect.apply(require, this, arguments);
          if (!value || typeof value.jsx !== "function" || typeof value.jsxs !== "function") return value;
          if (!imports.has(value)) imports.set(value, { ...value, jsx: wrapJsx(value.jsx), jsxs: wrapJsx(value.jsxs) });
          return imports.get(value);
        };
        Object.assign(localRequire, require);
        // The parent turn renderer can live in a different module. Restore our
        // callback at the exported item itself as well as local JSX boundaries.
        localRequire.d = (target, getters, values) => target !== exports ? require.d(target, getters, values) : require.d(target,
          Object.fromEntries(Object.entries(getters ?? {}).map(([name, get]) => [name, () => adaptItemExport(get())])),
          Object.fromEntries(Object.entries(values ?? {}).map(([name, value]) => [name, adaptItemExport(value)])));
        return factory(module, exports, localRequire);
      };
      wrappedFactories.add(wrapped);
      originalFactories.set(wrapped, factory);
      return wrapped;
    };
    const installFactories = (factories, cache) => {
      const entries = Object.entries(factories ?? {});
      const messages = entries.filter(([, factory]) => {
        const source = sourceOf(factory);
        return source.includes("work-followup:") && source.includes("userMessageProps:");
      });
      if (!messageUiInstalled && messages.length === 1) {
        const [id, factory] = messages[0];
        if (cache?.[id]) warn("The native Work message UI is already initialized; reload with the updated extension.");
        else factories[id] = wrapMessageUiFactory(factory);
        messageUiInstalled = true;
      }
      const matches = entries.filter(([, factory]) =>
        !wrappedFactories.has(factory) && isBuilder(sourceOf(factory)));
      if (!matches.length) return actionsInstalled;
      if (matches.length !== 1 || cache?.[matches[0][0]]) {
        warn("The native action builder is ambiguous or already initialized; reload with the updated extension.");
        actionsInstalled = true;
        return true;
      }
      const [id, factory] = matches[0];
      factories[id] = wrapFactory(factory);
      actionsInstalled = true;
      return true;
    };
    const attachRuntime = (candidate) => {
      if (runtime || !candidate?.m || !candidate?.c || typeof candidate.C !== "function") return;
      runtime = candidate;
      installFactories(candidate.m, candidate.c);
      if (actionsInstalled && messageUiInstalled) return;
      const original = candidate.C;
      let releaseImport = () => {};
      const finish = () => {
        if (!registration || !actionsInstalled || !messageUiInstalled) return;
        releaseImport();
        registration = null;
        if (candidate.C === register) candidate.C = original;
      };
      const register = function registerWorkActions(chunk) {
        if (registration) installFactories(chunk?.__webpack_modules__, candidate.c);
        finish();
        return Reflect.apply(original, this, arguments);
      };
      releaseImport = watchFactoryImports(candidate, (factories) => {
        if (registration) installFactories(factories, candidate.c);
        finish();
      });
      registration = { candidate, original, register, releaseImport };
      candidate.C = register;
    };

    const buttonContext = (button) => {
      try {
        const context = services.readUserContext(button);
        if (!context || !native || context.scope.get(native.origin, context.conversationId) !== "tpp") return null;
        return context;
      } catch { return null; }
    };
    const restoreButton = (button, saved) => {
      saved.observer.disconnect();
      const key = Object.getOwnPropertyNames(button).find((name) => name.startsWith("__reactProps$"));
      button.disabled = key ? Boolean(button[key]?.disabled) : saved.disabled;
      disabledButtons.delete(button);
    };
    const reconcile = () => {
      if (!runtime || !native) return;
      const busyButtons = new Set();
      for (const button of document.querySelectorAll("button")) {
        const action = nativeActionFor(button);
        if (action !== "edit" && action !== "send-edit") continue;
        const context = buttonContext(button);
        if (!context) continue;
        if (!guardedButtons.has(button)) {
          button.addEventListener("click", (event) => {
            const current = button.isConnected ? buttonContext(button) : null;
            if (!current || services.conversationBusy(current)) {
              event.preventDefault(); event.stopImmediatePropagation();
            }
          }, true);
          guardedButtons.add(button);
        }
        if (!services.conversationBusy(context)) continue;
        busyButtons.add(button);
        if (!disabledButtons.has(button)) {
          const observer = new MutationObserver(() => {
            const current = button.isConnected ? buttonContext(button) : null;
            if (current && services.conversationBusy(current) && !button.disabled) button.disabled = true;
          });
          disabledButtons.set(button, { observer, disabled: button.disabled });
          observer.observe(button, { attributes: true, attributeFilter: ["disabled"] });
        }
        if (!button.disabled) button.disabled = true;
      }
      for (const [button, saved] of disabledButtons) if (!busyButtons.has(button)) restoreButton(button, saved);
    };
    const stop = () => {
      disposed = true;
      for (const [button, saved] of disabledButtons) restoreButton(button, saved);
      if (registration && registration.candidate.C === registration.register) registration.candidate.C = registration.original;
      registration?.releaseImport();
      registration = null;
      factoryScan = null;
      callbacks.clear();
    };

    if (TEST_MODE) {
      globalThis.__chatgptWorkEditTest = {
        resolveNative, wrapBuilder, wrapFactory, installFactories, attachRuntime, performEdit, reconcile, stop,
        getServices: () => services,
        setServices: (value) => { services = value; }, setNative: (value) => { native = value; },
      };
    }
    return { attachRuntime, reconcile, stop };
  };

  const attachRuntime = (candidate) => {
    if (runtime || !candidate?.c || !candidate?.m) return false;
    runtime = candidate;
    scanNativeIcons();
    scanConversationIdentity();
    installFullHistory(candidate);
    workEditor?.attachRuntime(candidate);
    if (diagnostics) record("runtime-found", { cacheSize: Object.keys(runtime.c).length });
    scanSwitcher();
    return true;
  };

  const runtimeUrls = () => {
    const paths = [];
    const manifest = globalThis.__reactRouterManifest;
    if (Array.isArray(manifest?.entry?.imports)) paths.push(...manifest.entry.imports);
    if (typeof manifest?.entry?.module === "string") paths.push(manifest.entry.module);
    for (const link of document.querySelectorAll('link[rel="modulepreload"][href]')) paths.push(link.href);
    for (const script of document.scripts) {
      for (const match of script.textContent?.matchAll?.(/\bimport\(["']([^"']+\.js)["']\)/g) ?? []) {
        paths.push(match[1]);
      }
    }
    const urls = [];
    for (const path of paths) {
      try {
        const url = new URL(path, location.href);
        if (url.origin === location.origin && url.pathname.endsWith(".js")) urls.push(url);
      } catch {
        // A malformed manifest entry is simply not a runtime candidate.
      }
    }
    const unique = [...new Map(urls.map((url) => [url.href, url])).values()];
    unique.sort((a, b) => Number(RUNTIME_HINT.test(b.pathname)) - Number(RUNTIME_HINT.test(a.pathname)));
    return unique;
  };

  async function discoverRuntime() {
    if (runtime || stopped) return runtime;
    if (runtimeDiscovery) return runtimeDiscovery;
    runtimeDiscovery = (async () => {
      const urls = runtimeUrls();
      if (diagnostics) record("runtime-candidates", { count: urls.length, urls: urls.map((url) => url.pathname) });
      for (const url of urls) {
        if (attemptedRuntimeUrls.has(url.href)) continue;
        attemptedRuntimeUrls.add(url.href);
        if (diagnostics) diagnostics.runtimeImports++;
        try {
          const module = await import(url.href);
          if (attachRuntime(module.__webpack_require__)) {
            if (diagnostics) record("runtime-imported", { url: url.pathname });
            break;
          }
        } catch (error) {
          if (diagnostics) {
            diagnostics.runtimeImportFailures++;
            record("runtime-import-failed", { url: url.href, error: String(error) });
          }
        }
      }
      return runtime;
    })().finally(() => {
      runtimeDiscovery = null;
    });
    return runtimeDiscovery;
  }

  const reconcile = () => {
    frame = null;
    if (stopped) return;
    if (diagnostics) diagnostics.renders++;
    const currentPass = ++pass;
    // The native viewer stays hidden even if arrows, history or runtime discovery fail.
    hideNativeVersions();
    if (!isShell()) {
      stopWorkspaceWatch();
      for (const controls of document.querySelectorAll(CONTROLS)) controls.remove();
      for (const info of document.querySelectorAll(MODEL_INFO)) info.remove();
      releaseActivityWatches(currentPass);
      releaseNativeButtons(currentPass);
      trimGraphs();
      callCompanion("reconcile");
      return;
    }
    updateWorkspaceWatch();
    if (!runtime) void discoverRuntime();
    else scanNativeIcons();
    nativeArrowTemplate = [...document.querySelectorAll(".turn-action-controls")]
      .filter(activeWorkspace).map((row) => nativeArrowPair(nativeAssistantPaginationFor(row))).find(Boolean) ?? null;
    nativeArrowButtonClass = nativeArrowTemplate?.previous.className ??
      [...document.querySelectorAll(".turn-action-controls button")]
        .find((button) => activeWorkspace(button) && nativeActionFor(button) === "regenerate")?.className ?? VERSION_BUTTON_CLASS;
    const bubbles = [...document.querySelectorAll(USER_BUBBLE)].filter(activeWorkspace);
    let painted = 0;
    for (const bubble of bubbles) {
      const row = findUserActionRow(bubble);
      if (!row) continue;
      const context = readContext(bubble);
      if (!context) continue;
      watchConversationActivity(context, currentPass);
      const graph = graphFor(context);
      const activity = conversationActivity(context);
      const busy = activity !== false;
      if (!graph && !busy) continue;
      const hydrated = !busy && hydrateGraph(context, graph);
      // Known versions remain visible even when AppScope cannot accept the graph.
      if (paintUserPagination(bubble, context, graph, row, currentPass, busy, hydrated)) {
        painted++;
      }
    }
    const assistantPainted = reconcileAssistantPagination(currentPass);
    reconcileModelInfoMenus();
    callCompanion("reconcile");
    releaseActivityWatches(currentPass);
    releaseNativeButtons(currentPass);
    for (const controls of document.querySelectorAll(CONTROLS)) {
      if (controls.dataset.pass !== String(currentPass)) controls.remove();
    }
    trimGraphs();
    if (diagnostics) record("render", { bubbleCount: bubbles.length, painted, assistantPainted, graphCount: graphs.size });
    if (bubbles.length && graphs.size && !runtime) void discoverRuntime();
    else if (runtime && (!switcher || !activityAdapter)) scanSwitcher();
    workEditor?.reconcile();
  };

  function schedule() {
    if (stopped || frame !== null || typeof requestAnimationFrame !== "function") return;
    frame = requestAnimationFrame(reconcile);
  }

  const mutationMatters = (mutation) => {
    const companionDecision = callCompanion("mutationMatters", mutation);
    if (typeof companionDecision === "boolean") return companionDecision;
    if (mutation.target?.nodeType === 1 && mutation.target.closest?.(MODEL_INFO)) return false;
    if (mutation.type === "attributes" && mutation.target?.closest?.(CONTROLS)) return false;
    if (mutation.type === "attributes") return true;
    if (mutation.target?.nodeType === 1 && mutation.target.closest?.(".turn-action-controls")) return true;
    if (mutation.target?.nodeType === 1 && mutation.target.closest?.('[role="menu"]')) return true;
    const relevant = (node) => node.nodeType === 1 &&
      (node.matches?.("main") || node.querySelector?.("main") ||
       node.matches?.(USER_BUBBLE) || node.querySelector?.(USER_BUBBLE) ||
       node.matches?.(".turn-action-controls") || node.querySelector?.(".turn-action-controls") ||
       node.matches?.('[role="menu"]') || node.querySelector?.('[role="menu"]') ||
       node.matches?.('link[rel="modulepreload"]'));
    return [...mutation.addedNodes, ...mutation.removedNodes].some(relevant);
  };

  const observe = () => {
    const root = document.documentElement;
    if (!root || observer) return;
    observer = new MutationObserver((mutations) => {
      if (isShell() && !runtime) void discoverRuntime();
      if (mutations.some(mutationMatters)) schedule();
    });
    observer.observe(root, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: [SHELL_ATTRIBUTE, "lang", "data-user-message-bubble", "data-chatgpt-selection-message-id", "aria-label", "aria-expanded", "aria-labelledby"],
    });
    if (isShell() && !runtime) void discoverRuntime();
    schedule();
  };

  const debugSnapshot = () => {
    if (!diagnostics) return null;
    const graphSnapshots = [...graphs.values()].map((graph) => ({
      conversationId: graph.conversationId,
      currentNode: graph.currentNode,
      revision: graph.revision,
      mapping: graph.mapping,
      summary: graphSummary(graph),
    }));
    return {
      version: VERSION,
      capturedAt: new Date().toISOString(),
      location: { origin: location.origin, pathname: location.pathname },
      document: {
        build: document.documentElement?.getAttribute("data-build") ?? null,
        shell: isShell(),
        lang: document.documentElement?.lang ?? "",
        readyState: document.readyState,
      },
      diagnostics: {
        ...diagnostics,
        events: diagnostics.events.slice(),
      },
      graphs: graphSnapshots,
      controls: [...document.querySelectorAll(CONTROLS)].map((controls) => ({
        conversationId: controls.dataset.conversationId ?? null,
        messageId: controls.dataset.messageId ?? null,
        caption: controls.textContent,
      })),
    };
  };

  const downloadDebugSnapshot = () => {
    const blob = new Blob([JSON.stringify(debugSnapshot(), null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `chatgpt-version-arrows-appshell-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 0);
  };

  workEditor = createWorkEditor();
  // A companion may use these shared mechanisms, but is never required.
  if (typeof dispatchEvent === "function" && typeof CustomEvent === "function") {
    dispatchEvent(new CustomEvent("chatgpt-version-arrows:connect", { detail: (initialize) => {
      if (companion || typeof initialize !== "function") return;
      try {
        companion = initialize(Object.freeze({
          USER_BUBBLE, ASSISTANT_MESSAGE, readContext, conversationKey, conversationBusy,
          graphFor, hydrateGraph, requestSwitch, clientText, getFiber, currentFiber, isShell, schedule,
          modelInfoFor, modelCaptionFor,
          watchActivity: (context) => watchConversationActivity(context, pass),
          isStopped: () => stopped, testMode: TEST_MODE,
        })) ?? null;
      } catch (error) {
        warnOnce("companion-failed", "An optional panel could not be started.", { error: String(error) });
      }
    } }));
  }

  if (document.documentElement) observe();
  else {
    rootObserver = new MutationObserver(() => {
      if (!document.documentElement) return;
      rootObserver.disconnect();
      rootObserver = null;
      observe();
    });
    rootObserver.observe(document, { childList: true });
  }
  addEventListener("pageshow", schedule);
  addEventListener("popstate", schedule);
  addEventListener("load", () => {
    schedule();
    if (isShell() && graphs.size && !runtime) void discoverRuntime().then((value) => {
      if (!value) warnOnce("runtime-missing", "The webpack runtime could not be discovered from loaded module preloads.");
    });
  }, { once: true });
  addEventListener("pagehide", (event) => {
    if (event.persisted) return;
    stopped = true;
    if (frame !== null) cancelAnimationFrame(frame);
    observer?.disconnect();
    rootObserver?.disconnect();
    stopWorkspaceWatch();
    releaseActivityWatches(-1);
    releaseNativeButtons(-1);
    workEditor?.stop();
    callCompanion("stop");
    if (historyRegistration && historyRegistration.candidate.C === historyRegistration.register) {
      historyRegistration.candidate.C = historyRegistration.original;
    }
    historyRegistration?.releaseImport();
  }, { once: true });

  if (DIAGNOSTICS_ENABLED) {
    globalThis.__chatgptBatchPagination = {
      version: VERSION,
      getDebugSnapshot: debugSnapshot,
      downloadDebugSnapshot,
    };
  }

  if (TEST_MODE) {
    globalThis.__chatgptBatchPaginationTest = {
      attachRuntime,
      assistantVariants,
      captureFullHistory,
      conversationKey,
      conversationBusy,
      createGraphState,
      currentFiber,
      clientText,
      intlFor,
      nativeActionFor,
      nativeAssistantPaginationFor,
      resolveNativeIcons,
      updateControlLabels,
      graphFor,
      graphSummary,
      getGraphSummaryRuns: () => diagnostics.graphSummaries,
      hydrateGraph,
      installFullHistory,
      wrapHistoryLoader,
      mergeMappings,
      mutationMatters,
      modelInfoFor,
      modelCaptionFor,
      readContext,
      reconcileModelInfoMenus,
      runtimeUrls,
      scanSwitcher,
      setActivityAdapter: (adapter) => { activityAdapter = adapter; schedule(); },
      userVariants,
    };
  }
})();
