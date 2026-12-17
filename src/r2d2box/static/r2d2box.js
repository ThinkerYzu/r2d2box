// r2d2box — the browser half: one chat box, mounted into a host's element.
//
//     const box = R2D2Box.mount(document.getElementById('chat'), {
//       endpoint: '/chat', topic: 'bug-1992198', session: 's1',
//     });
//
// The box draws the conversation and nothing else. Session pickers, close
// buttons and panel headers are the host's, built on the same router's REST
// endpoints.
//
// Four things here are less obvious than they look, and each is a bug one of
// the two applications this library was extracted from already shipped:
//
// **The server owns the composer's disabled state.** `turn_active` and the
// task set arrive from the session and are replaced, never accumulated. A
// turn another tab started disables this tab's input, and a task that finished
// while the socket was down cannot leave the input stuck. A monitor is the one
// kind of task that does not block the input, because it may never end. The
// Stop button follows the same rule: it acts on the turns the server says are
// open, and "stopping" is the `turn_cancel` broadcast, not the click.
//
// **An `attached` message is a reset point, not an update.** The transcript in
// it is authoritative and `seq` may have restarted, so it replaces what is on
// screen rather than merging into it.
//
// **A message with no `seq` is about this connection, not the conversation.**
// It is shown and then forgotten: recording it would put one tab's complaint
// into a transcript every tab shares.
//
// **Markdown is sanitized before it reaches innerHTML, always.** `marked` then
// DOMPurify, and plain text if either is missing. It is the one line most
// likely to be "simplified" away, because the renderer this one is modelled on
// did not have it.

(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.R2D2Box = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // How many tool and thinking blocks stay visible at the end of a turn.
  // Older ones fold into one collapsed container, so a turn that ran twenty
  // greps does not bury the answer it produced.
  var VISIBLE_BLOCKS = 3;

  // Scroll is anchored to the bottom only while the reader is already there,
  // within this many pixels. Anything more and they have scrolled up to read
  // something, and moving the view under them is the rudest thing a live
  // panel can do.
  var BOTTOM_SLACK_PX = 50;

  // Reconnect backoff, in milliseconds. A dropped socket is usually a server
  // restart or a laptop lid, so the first retry is quick and the ceiling is
  // low enough that a returning browser reattaches without the reader waiting.
  var RECONNECT_MIN_MS = 500;
  var RECONNECT_MAX_MS = 10000;

  // How often a blocked composer asks the session what is still running.
  // Nothing should need this — the stream reports every turn and task — but a
  // message lost to a dropped socket would otherwise leave the input disabled
  // until a reload, which is a bug one of the original implementations shipped
  // twice.
  var STATUS_POLL_MS = 15000;

  // Task kinds that are not expected to end on their own. A monitor watches
  // until something stops it, so it must not gate the composer: a person can
  // go on talking to an agent that is watching a log, and a box that waited
  // for the watch to finish would never take another word.
  var ENDLESS_TASK_KINDS = { monitor: true };

  // The kind assumed for a task that names none, which is what an older server
  // sends. Those were all shell commands, and shell commands end.
  var DEFAULT_TASK_KIND = 'shell';

  // A task block's header, by kind. Anything not listed here — a kind this
  // box predates — reads as the generic label rather than as blank.
  var TASK_KIND_LABELS = { shell: 'Shell command', monitor: 'Monitor', agent: 'Subagent' };

  // ---- small DOM helpers ----------------------------------------------------

  /** Build one element, with a class and optional text, in `doc`. */
  function make(doc, tag, className, text) {
    var el = doc.createElement(tag);
    if (className) el.className = className;
    if (text != null) el.textContent = text;
    return el;
  }

  /** True when `el` is scrolled to within `BOTTOM_SLACK_PX` of its bottom. */
  function atBottom(el) {
    return el.scrollHeight - el.scrollTop - el.clientHeight <= BOTTOM_SLACK_PX;
  }

  /**
   * Run `fn`, then keep the message list pinned to the bottom if it already was.
   *
   * Every insertion that changes the list's height goes through this. The
   * check has to happen before the mutation — afterwards the new content has
   * already moved the numbers it reads.
   */
  function withScrollAnchor(listEl, fn) {
    var pinned = atBottom(listEl);
    fn();
    if (pinned) listEl.scrollTop = listEl.scrollHeight;
  }

  /**
   * A global the page may or may not have loaded, or null.
   *
   * `marked` and DOMPurify are vendored scripts a host includes with its own
   * tags, so either can be absent — a blocked CDN, a typo'd path, a page that
   * chose not to ship them. Looking them up through the mount element's own
   * window rather than a bare identifier is also what lets a test hand the box
   * a stubbed pair.
   */
  function globalIn(doc, name) {
    var view = doc.defaultView;
    if (view && view[name]) return view[name];
    if (typeof globalThis !== 'undefined' && globalThis[name]) return globalThis[name];
    return null;
  }

  // ---- the conversation's own shapes ---------------------------------------

  /**
   * The plain text inside a `tool_result`'s `content`, whatever shape it came in.
   *
   * It is either a string or a list of content blocks, and an unrecognized
   * shape is JSON rather than `[object Object]` — a tool that returns
   * something new should still be readable in the panel.
   */
  function flattenContent(content) {
    if (content == null) return '';
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
      var parts = [];
      for (var i = 0; i < content.length; i++) {
        var block = content[i];
        if (typeof block === 'string') parts.push(block);
        else if (block && block.type === 'text' && typeof block.text === 'string') {
          parts.push(block.text);
        } else if (block) {
          try { parts.push(JSON.stringify(block)); } catch (e) { /* skip */ }
        }
      }
      return parts.join('\n');
    }
    try { return JSON.stringify(content); } catch (e) { return String(content); }
  }

  /** `text`, cut to `max` characters with a trailing ellipsis if it was longer. */
  function truncate(text, max) {
    return text.length > max ? text.slice(0, max - 3) + '...' : text;
  }

  /** A one-line summary of a tool's input for its collapsed header. */
  function summarizeInput(input) {
    if (input == null) return '';
    if (typeof input === 'string') return input;
    var interesting = input.command || input.pattern || input.file_path || input.prompt
      || input.query || input.path || changedPaths(input.changes) || toolCalled(input);
    var text = typeof interesting === 'string' ? interesting : null;
    if (text == null) {
      try { text = JSON.stringify(input); } catch (e) { text = String(input); }
    }
    return truncate(text, 120);
  }

  /** The files a codex `fileChange` touches, comma-separated, or null. */
  function changedPaths(changes) {
    if (!Array.isArray(changes)) return null;
    var paths = [];
    for (var i = 0; i < changes.length; i++) {
      if (changes[i] && typeof changes[i].path === 'string') paths.push(changes[i].path);
    }
    return paths.length ? paths.join(', ') : null;
  }

  /** `server.tool` for a codex `mcpToolCall`, `tool` for one with no server, or null. */
  function toolCalled(input) {
    if (typeof input.tool !== 'string') return null;
    return typeof input.server === 'string' ? input.server + '.' + input.tool : input.tool;
  }

  /** The header label for a task's kind — the generic name for one this box predates. */
  function taskKindLabel(kind) {
    return TASK_KIND_LABELS[kind] || 'Background task';
  }

  /**
   * Build a `task_start`'s box, expanded from the moment it is created.
   *
   * Unlike a tool call, which is worth reading only once it has an answer,
   * a task is why the composer is about to block — so its command is shown
   * immediately rather than behind a click. `finishTaskBlock` folds it once
   * there is a result to read instead of a reason to wait.
   */
  function buildTaskBlock(doc, kind, summary, command) {
    var block = make(doc, 'div', 'r2d2-task r2d2-task-running r2d2-expanded');
    var header = make(doc, 'div', 'r2d2-task-header');
    var status = make(doc, 'span', 'r2d2-task-status', '⋯');
    header.appendChild(status);
    header.appendChild(make(doc, 'span', 'r2d2-task-kind', taskKindLabel(kind)));
    header.appendChild(
      make(doc, 'span', 'r2d2-task-summary', truncate(summary || command || '', 120))
    );
    header.addEventListener('click', function () {
      block.classList.toggle('r2d2-expanded');
    });
    block.appendChild(header);

    var body = make(doc, 'div', 'r2d2-task-body');
    if (command) body.appendChild(make(doc, 'pre', 'r2d2-task-command', command));
    block.appendChild(body);

    block._statusEl = status;
    block._bodyEl = body;
    return block;
  }

  /**
   * Close a task's box: mark how it ended, add its output, and fold it away.
   *
   * `completed` is the only ending that reads as success; `failed` reads as
   * an error, and `killed` or `stopped` — a deliberate end, most often a
   * monitor's — reads as neither, since coloring it red would call an eviction
   * or a "stop watching" click a failure.
   */
  function finishTaskBlock(block, message) {
    block.classList.remove('r2d2-task-running');
    block.classList.remove('r2d2-expanded');
    if (message.status === 'completed') {
      block.classList.add('r2d2-task-ok');
      block._statusEl.textContent = '✓';
    } else if (message.status === 'failed') {
      block.classList.add('r2d2-task-error');
      block._statusEl.textContent = '✗';
    } else {
      block._statusEl.textContent = '■';
    }
    if (message.output) {
      var doc = block.ownerDocument;
      block._bodyEl.appendChild(make(doc, 'pre', 'r2d2-task-output', message.output));
    }
  }

  /** The turn id a message names, or null for one that names no turn. */
  function turnIdOf(message) {
    return message && message.turn && typeof message.turn.id === 'string'
      ? message.turn.id
      : null;
  }

  /**
   * The WebSocket URL for a mounted router's `endpoint`.
   *
   * `endpoint` is the prefix the host mounted the router under — `/chat` — so
   * the socket is one path segment below it. An absolute `ws://` or `wss://`
   * endpoint is taken as given, which is what a test or a cross-origin host
   * passes.
   */
  function socketUrl(doc, endpoint) {
    var prefix = String(endpoint == null ? '' : endpoint).replace(/\/+$/, '');
    if (/^wss?:\/\//.test(prefix)) return prefix + '/ws';
    if (prefix && prefix.charAt(0) !== '/') prefix = '/' + prefix;
    var location = doc.defaultView && doc.defaultView.location;
    if (!location) return 'ws://localhost' + prefix + '/ws';
    var scheme = location.protocol === 'https:' ? 'wss:' : 'ws:';
    return scheme + '//' + location.host + prefix + '/ws';
  }

  // ---- one turn on screen ---------------------------------------------------

  /**
   * The elements one turn draws into, created on the first message about it.
   *
   * A turn is the unit the whole panel is organized around: the question, the
   * prose answering it, and the tool and thinking blocks underneath. The box
   * keeps one of these per turn id, so a message can find its turn however
   * long after the last one it arrives — and a transcript replayed at attach
   * builds exactly the same objects as a turn watched live.
   */
  function TurnView(box, id, kind) {
    this.box = box;
    this.id = id;
    this.kind = kind || 'user';
    this.doc = box.doc;
    this.ended = false;
    this.promptEl = null;
    this.rawMarkdown = '';
    this.contentEl = null;
    this.blocks = [];
    this.foldEl = null;
    this.toolBlocks = {};

    this.el = make(this.doc, 'div', 'r2d2-message r2d2-message-assistant');
    if (this.kind !== 'user') this.el.className += ' r2d2-message-background';
    this.el.setAttribute('data-turn', id);
    var label = this.kind === 'user' ? 'Agent' : 'Background task';
    this.el.appendChild(make(this.doc, 'div', 'r2d2-role', label));
  }

  /**
   * Draw the question this turn answers, above the turn's own block.
   *
   * Called twice for the same turn in the ordinary case — once from the
   * `turn_prompt` broadcast and once if the turn is later replayed from the
   * transcript's `user` field — so it does nothing the second time.
   */
  TurnView.prototype.setPrompt = function (text) {
    if (this.promptEl || text == null || !this.el.parentNode) return;
    this.promptEl = make(this.doc, 'div', 'r2d2-message r2d2-message-user');
    this.promptEl.appendChild(make(this.doc, 'div', 'r2d2-role', 'You'));
    this.promptEl.appendChild(make(this.doc, 'div', 'r2d2-content', text));
    this.el.parentNode.insertBefore(this.promptEl, this.el);
  };

  /**
   * Append one `text` message to this turn's prose.
   *
   * The whole turn's Markdown is re-rendered from the accumulated source
   * rather than appended to as HTML, because a fenced code block or a list
   * only parses correctly once its later lines have arrived. Successive `text`
   * messages are separated by a rule: a turn that answers, calls a tool and
   * answers again is three statements, and running them together reads as one
   * wall of prose.
   */
  TurnView.prototype.appendText = function (text) {
    if (!text) return;
    if (!this.contentEl) {
      this.contentEl = make(this.doc, 'div', 'r2d2-content r2d2-markdown');
      this.el.appendChild(this.contentEl);
    }
    this.rawMarkdown += (this.rawMarkdown ? '\n\n---\n\n' : '') + text;
    this.box.renderMarkdownInto(this.contentEl, this.rawMarkdown);
  };

  /**
   * Add one tool or thinking block, folding away whatever it pushed out of sight.
   *
   * Blocks are collapsed by default and expand on a click. Only the last
   * `VISIBLE_BLOCKS` stay in place; the rest move into one collapsed container
   * kept immediately above the oldest block still visible, so the fold and the
   * blocks it hides read as one run.
   *
   * The fold is repositioned on every fold rather than placed once, because a
   * turn's prose is a single element that lands wherever the first `text`
   * message of the turn arrived. A turn that ran a tool, spoke, then ran more
   * tools has that prose sitting between its early and late blocks, and a fold
   * left at the oldest folded block's position would be stranded above it with
   * the visible blocks below.
   */
  TurnView.prototype.addBlock = function (block) {
    this.blocks.push(block);
    this.el.appendChild(block);
    if (this.blocks.length <= VISIBLE_BLOCKS) return;

    var stale = this.blocks[this.blocks.length - 1 - VISIBLE_BLOCKS];
    if (!this.foldEl) {
      this.foldEl = make(this.doc, 'div', 'r2d2-fold');
      var toggle = make(this.doc, 'div', 'r2d2-fold-toggle');
      var fold = this.foldEl;
      toggle.addEventListener('click', function () {
        fold.classList.toggle('r2d2-expanded');
        updateFoldToggle(fold);
      });
      this.foldEl.appendChild(toggle);
    }
    this.foldEl.appendChild(stale);
    this.el.insertBefore(this.foldEl, this.blocks[this.blocks.length - VISIBLE_BLOCKS]);
    updateFoldToggle(this.foldEl);
  };

  /** Relabel a fold container with how many blocks it is currently hiding. */
  function updateFoldToggle(foldEl) {
    var toggle = foldEl.firstChild;
    var hidden = foldEl.children.length - 1;   // the toggle itself is a child
    var noun = hidden === 1 ? 'item' : 'items';
    toggle.textContent = foldEl.classList.contains('r2d2-expanded')
      ? 'Hide ' + hidden + ' older ' + noun
      : '+' + hidden + ' older ' + noun;
  }

  /** Draw a `tool_use`, and remember it so its result can find it. */
  TurnView.prototype.addToolUse = function (message) {
    var block = make(this.doc, 'div', 'r2d2-tool r2d2-tool-running');
    var header = make(this.doc, 'div', 'r2d2-tool-header');
    var status = make(this.doc, 'span', 'r2d2-tool-status', '⋯');
    header.appendChild(status);
    header.appendChild(make(this.doc, 'span', 'r2d2-tool-name', message.tool || 'tool'));
    header.appendChild(
      make(this.doc, 'span', 'r2d2-tool-summary', summarizeInput(message.input))
    );
    header.addEventListener('click', function () {
      block.classList.toggle('r2d2-expanded');
    });
    block.appendChild(header);

    var body = make(this.doc, 'div', 'r2d2-tool-body');
    var input = make(this.doc, 'pre', 'r2d2-tool-input');
    try { input.textContent = JSON.stringify(message.input, null, 2); }
    catch (e) { input.textContent = String(message.input); }
    body.appendChild(input);
    block.appendChild(body);

    block._statusEl = status;
    block._bodyEl = body;
    if (typeof message.tool_use_id === 'string') {
      this.toolBlocks[message.tool_use_id] = block;
    }
    this.addBlock(block);
    return block;
  };

  /**
   * Attach a `tool_result` to the call it answers.
   *
   * Matched by `tool_use_id`, falling back to the most recent tool still
   * waiting: a `tool_result` can arrive with no turn of its own when the
   * transcript runs ahead of agent-proxy's turn accounting, and a result shown
   * against the wrong call is still better than one dropped. With no candidate
   * at all it becomes a note, which is what a client that attached mid-turn
   * sees.
   */
  TurnView.prototype.addToolResult = function (message) {
    var block = this.toolBlocks[message.tool_use_id];
    if (!block) block = this.lastRunningTool();
    if (!block) {
      this.box.appendNote(message.is_error ? 'tool error (no matching call)'
                                           : 'tool result (no matching call)');
      return;
    }
    block.classList.remove('r2d2-tool-running');
    block.classList.add(message.is_error ? 'r2d2-tool-error' : 'r2d2-tool-ok');
    block._statusEl.textContent = message.is_error ? '✗' : '✓';
    var result = make(this.doc, 'pre', 'r2d2-tool-result', flattenContent(message.content));
    block._bodyEl.appendChild(result);
  };

  /** The newest tool block whose result has not arrived, or null. */
  TurnView.prototype.lastRunningTool = function () {
    for (var i = this.blocks.length - 1; i >= 0; i--) {
      if (this.blocks[i].classList.contains('r2d2-tool-running')) return this.blocks[i];
    }
    return null;
  };

  /** Start a collapsed Thinking block and return its body for later fragments. */
  TurnView.prototype.addThinking = function (text) {
    var block = make(this.doc, 'div', 'r2d2-thinking');
    var header = make(this.doc, 'div', 'r2d2-thinking-header', 'Thinking');
    header.addEventListener('click', function () {
      block.classList.toggle('r2d2-expanded');
    });
    block.appendChild(header);
    var body = make(this.doc, 'div', 'r2d2-thinking-body', text);
    block.appendChild(body);
    this.addBlock(block);
    return body;
  };

  /** Mark the turn finished, and say so when it failed. */
  TurnView.prototype.end = function (message) {
    this.ended = true;
    this.el.classList.add('r2d2-turn-ended');
    if (message.outcome === 'error') {
      this.el.classList.add('r2d2-turn-failed');
      var reason = message.error ? ': ' + message.error : '';
      this.el.appendChild(make(this.doc, 'div', 'r2d2-note', 'turn ended in error' + reason));
    } else if (message.outcome === 'cancelled') {
      // Stopped on purpose, so neither the error color nor silence: a turn
      // that ends without an answer and says nothing reads as a broken one.
      this.el.classList.add('r2d2-turn-cancelled');
      this.el.appendChild(make(this.doc, 'div', 'r2d2-note', 'turn cancelled'));
    }
  };

  // ---- the box --------------------------------------------------------------

  /**
   * One mounted chat box. Built by `R2D2Box.mount`, never with `new` directly.
   *
   * `options` needs `endpoint` (the prefix the host mounted the router under)
   * and `topic`; `session` is optional, and leaving it out asks the server for
   * a new one and reports its name through the `attached` event. `attach:
   * false` builds the box without opening a socket, for a host that wants to
   * choose the conversation first.
   */
  function Box(element, options) {
    this.el = element;
    this.doc = element.ownerDocument;
    this.options = options;
    this.endpoint = options.endpoint || '';
    this.topic = options.topic || null;
    this.session = options.session || null;

    this.SocketImpl = options.WebSocket || globalIn(this.doc, 'WebSocket');
    this.context = null;
    this.handlers = {};
    this.destroyed = false;

    this.socket = null;
    this.reconnectDelay = RECONNECT_MIN_MS;
    this.reconnectTimer = null;
    this.statusTimer = null;
    // A resync is in flight: an `attach` sent because the stream lost
    // messages. It is cleared by the `attached` that answers it, and stops a
    // storm of resyncs while that answer is on its way.
    this.resyncing = false;
    this.lastSeq = null;
    this.pendingText = null;

    this.turns = {};
    this.turnOrder = [];
    this.openTurns = {};
    // Open turns a `turn_cancel` has been broadcast for, id to true. Set from
    // the server's message and never from the click, so a tab that only
    // watches shows "Stopping" at the same moment as the one that asked.
    this.cancelling = {};
    // Outstanding background tasks, id to kind. The kind decides whether one
    // gates the composer; see `ENDLESS_TASK_KINDS`.
    this.tasks = {};
    // A running task's box, id to element, so its `task_end` can find and
    // fold it wherever it was drawn — a monitor's routinely arrives with no
    // `turn` at all, long after the turn that started it has ended.
    this.taskBlocks = {};
    this.inputForms = {};
    this.inputReady = false;
    this.processAlive = false;
    this.replayTurn = null;
    this.thinkingRun = null;

    this.build();
    if (options.attach !== false && this.topic) this.connect();
  }

  /**
   * Lay out the panel inside the host's element.
   *
   * The element itself becomes the box's root, so a host styles the outside of
   * it and overrides the custom properties on it. Anything
   * already inside is cleared: mounting twice into one element should not
   * leave the first box's messages behind it.
   */
  Box.prototype.build = function () {
    var self = this;
    this.el.className = (this.el.className ? this.el.className + ' ' : '') + 'r2d2-box';
    this.el.textContent = '';

    this.messagesEl = make(this.doc, 'div', 'r2d2-messages');
    this.questionsEl = make(this.doc, 'div', 'r2d2-questions');
    this.questionsEl.style.display = 'none';
    this.composerEl = make(this.doc, 'div', 'r2d2-composer');
    this.badgeEl = make(this.doc, 'div', 'r2d2-context-badge');
    this.badgeEl.style.display = 'none';
    this.inputEl = make(this.doc, 'textarea', 'r2d2-input');
    this.inputEl.setAttribute('rows', '3');
    this.inputEl.setAttribute('placeholder', 'Ask the agent…');
    this.sendEl = make(this.doc, 'button', 'r2d2-send', 'Send');
    this.sendEl.setAttribute('type', 'button');
    // Stop shares Send's place rather than sitting beside it, and takes it
    // whenever there is a turn to stop: a button that is present and disabled
    // most of the time is furniture, and the box draws the conversation and
    // nothing else. Which of the two holds the slot is `refreshComposer`'s.
    this.stopEl = make(this.doc, 'button', 'r2d2-stop', 'Stop');
    this.stopEl.setAttribute('type', 'button');

    this.composerEl.appendChild(this.badgeEl);
    this.composerEl.appendChild(this.inputEl);
    this.composerEl.appendChild(this.stopEl);
    this.composerEl.appendChild(this.sendEl);
    this.el.appendChild(this.messagesEl);
    this.el.appendChild(this.composerEl);

    this.sendEl.addEventListener('click', function () { self.submit(); });
    this.stopEl.addEventListener('click', function () { self.cancel(); });
    this.inputEl.addEventListener('keydown', function (event) {
      // Enter sends and Shift+Enter breaks the line, which is what both apps
      // this replaces already do. `isComposing` is what keeps an IME's
      // confirming Enter from sending a half-typed sentence.
      if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return;
      if (event.preventDefault) event.preventDefault();
      self.submit();
    });
    this.refreshComposer();
  };

  // ---- the socket -----------------------------------------------------------

  /**
   * Open the WebSocket and attach as soon as it is up.
   *
   * Safe to call with one already open — it does nothing. A socket that closes
   * reconnects on a backoff until `destroy`, and the `attached` that follows
   * a reconnect replaces the transcript rather than adding to it.
   */
  Box.prototype.connect = function () {
    if (this.destroyed || this.socket || !this.SocketImpl) return;
    var self = this;
    var socket = new this.SocketImpl(socketUrl(this.doc, this.endpoint));
    this.socket = socket;

    socket.onopen = function () {
      self.reconnectDelay = RECONNECT_MIN_MS;
      self.emit('connected', { type: 'connected' });
      self.sendAttach();
    };
    socket.onmessage = function (event) {
      var message;
      try { message = JSON.parse(event.data); }
      catch (e) { return; }
      if (message && typeof message === 'object') self.handle(message);
    };
    socket.onclose = function () {
      if (self.socket !== socket) return;
      self.socket = null;
      self.inputReady = false;
      self.refreshInputForms();
      self.emit('disconnected', { type: 'disconnected' });
      self.scheduleReconnect();
    };
    socket.onerror = function () { /* onclose does the recovery */ };
  };

  /** Reopen the socket after a growing delay, until `destroy` stops it. */
  Box.prototype.scheduleReconnect = function () {
    if (this.destroyed || this.reconnectTimer) return;
    var self = this;
    var delay = this.reconnectDelay;
    this.reconnectDelay = Math.min(delay * 2, RECONNECT_MAX_MS);
    this.reconnectTimer = this.setTimeout(function () {
      self.reconnectTimer = null;
      self.connect();
    }, delay);
  };

  /** Send one command, or drop it if the socket is not up. */
  Box.prototype.send = function (command) {
    if (!this.socket || this.socket.readyState !== 1) return false;
    this.socket.send(JSON.stringify(command));
    return true;
  };

  /** Ask to be subscribed to this box's topic and session. */
  Box.prototype.sendAttach = function () {
    if (!this.topic) return;
    this.inputReady = false;
    this.refreshInputForms();
    var command = { type: 'attach', topic: this.topic };
    if (this.session) command.session = this.session;
    this.send(command);
  };

  /**
   * Switch this box to another conversation, in place.
   *
   * The screen is not cleared here: the `attached` that answers does that, so
   * a failed switch leaves the reader looking at the conversation they still
   * have rather than at nothing. Passing no session asks for a new one.
   */
  Box.prototype.attach = function (topic, session) {
    this.topic = topic;
    this.session = session || null;
    if (!this.socket) this.connect();
    else this.sendAttach();
  };

  // ---- incoming messages ----------------------------------------------------

  /**
   * Route one server→client message: reset, reconcile, draw, then tell the host.
   *
   * The `seq` check comes first because it decides whether the rest of the
   * stream can be trusted. A message with no `seq` is this connection's own
   * business — a refused command — and is shown without touching the
   * conversation.
   */
  Box.prototype.handle = function (message) {
    var type = message.type;
    if (type === 'attached') {
      this.resyncing = false;
      this.lastSeq = message.seq;
      this.reset();
      this.session = message.session || this.session;
      this.renderTranscript(message.turns || []);
      this.inputReady = true;
      this.applyState(message);
    } else if (type === 'status') {
      // Not a broadcast: the `seq` it carries is the last one the session
      // sent, so anything above what we have read means messages were lost.
      if (typeof message.seq === 'number' && this.lastSeq !== null
          && message.seq > this.lastSeq) {
        this.resync();
      } else {
        this.applyState(message);
      }
    } else if (typeof message.seq === 'number' && message.scope !== 'connection') {
      if (this.lastSeq !== null && message.seq > this.lastSeq + 1) {
        this.resync();
      } else {
        this.lastSeq = message.seq;
        this.record(message);
      }
    } else {
      this.showConnectionMessage(message);
    }
    this.emit(type, message);
  };

  /**
   * Ask for the whole conversation again, because this one has a hole in it.
   *
   * A gap in `seq` means the socket dropped messages, and everything drawn
   * after a missing `tool_use` or `turn_end` would be wrong in a way the
   * reader cannot see. Re-attaching is the only honest repair: the `attached`
   * that answers replaces the screen.
   */
  Box.prototype.resync = function () {
    if (this.resyncing) return;
    this.resyncing = true;
    this.sendAttach();
  };

  /**
   * Fold one broadcast into the conversation: its turn's state, then the screen.
   *
   * Every message here belongs to the shared stream, so an unrecognized type
   * is drawn as nothing and passed to the host's handlers rather than treated
   * as an error — agent-proxy's own versioning guidance, and what keeps a new
   * message type from breaking the panel.
   */
  Box.prototype.record = function (message) {
    var type = message.type;
    if (type === 'turn_start') {
      this.openTurns[turnIdOf(message)] = true;
    } else if (type === 'turn_end') {
      delete this.openTurns[turnIdOf(message)];
      delete this.cancelling[turnIdOf(message)];
    } else if (type === 'turn_cancel') {
      this.cancelling[turnIdOf(message)] = true;
    } else if (type === 'task_start') {
      if (message.task && message.task.id) {
        this.tasks[message.task.id] = message.task.kind || DEFAULT_TASK_KIND;
      }
    } else if (type === 'task_end') {
      if (message.task && message.task.id) delete this.tasks[message.task.id];
    } else if (type === 'session_closed') {
      this.handleSessionClosed();
      return;
    } else if (type === 'process_exited') {
      this.processAlive = false;
    } else if (type === 'turn_prompt') {
      // The prompt is on screen now, so there is nothing left to hand back if
      // a later command of this connection's is refused. The turn is open
      // from here too — the server has held it open since the ack — so the
      // composer blocks on it, and Stop can withdraw it before it even runs.
      this.pendingText = null;
      this.openTurns[turnIdOf(message)] = true;
    }
    if (type === 'input_request') {
      var requests = Object.keys(this.inputForms).map(function (id) {
        var form = this.inputForms[id];
        return Object.assign({}, form.request, { state: form.state });
      }, this);
      requests.push(Object.assign({}, message.request, { turn: message.turn, state: 'pending' }));
      this.syncInputRequests(requests);
    } else if (type === 'input_answering') {
      var form = this.inputForms[message.request];
      if (form) { form.state = 'answering'; this.updateInputForm(form); }
    } else if (type === 'input_resolved') {
      var resolved = this.inputForms[message.request];
      if (resolved) {
        this.questionsEl.removeChild(resolved.el);
        delete this.inputForms[message.request];
        if (!Object.keys(this.inputForms).length && this.questionsEl.parentNode) {
          this.questionsEl.parentNode.removeChild(this.questionsEl);
        }
      }
    } else if (type === 'process_exited') {
      this.syncInputRequests([]);
    }
    this.draw(message);
    this.refreshComposer();
  };

  /**
   * Draw one message into its turn, or as a note when it belongs to no turn.
   *
   * Shared by the live stream and by a transcript replayed at attach, which is
   * what makes a reattached tab look exactly like one that never left.
   */
  Box.prototype.draw = function (message) {
    var previousThinking = this.thinkingRun;
    this.thinkingRun = null;
    if (message.type === 'input_request') {
      if (this.inputForms[message.request.id]) return;
      this.appendNote((message.request.questions || []).map(function (q) { return q.question; }).join(' '));
      return;
    }
    if (message.type === 'input_resolved' || message.type === 'input_answering') return;
    var self = this;
    withScrollAnchor(this.messagesEl, function () {
      var id = turnIdOf(message);
      if (id === null) {
        self.drawUnturned(message);
        return;
      }
      var turn = self.turnFor(id, message.turn.kind);
      switch (message.type) {
        case 'turn_prompt': turn.setPrompt(message.text); break;
        case 'text': turn.appendText(message.text); break;
        case 'thinking': {
          var text = message.text || '';
          // Replay groups events by turn. A sequence gap marks an intervening
          // broadcast that was stored under another turn or omitted.
          var adjacent = previousThinking && previousThinking.turn === turn
            && (typeof previousThinking.seq !== 'number' || typeof message.seq !== 'number'
                || message.seq === previousThinking.seq + 1);
          var body;
          if (adjacent) {
            body = previousThinking.body;
            body.textContent += text;
          } else {
            body = turn.addThinking(text);
          }
          self.thinkingRun = { turn: turn, body: body, seq: message.seq };
          break;
        }
        case 'tool_use': turn.addToolUse(message); break;
        case 'tool_result': turn.addToolResult(message); break;
        case 'task_start': self.startTask(message, turn); break;
        case 'task_end': self.endTask(message); break;
        case 'turn_end': turn.end(message); break;
        case 'error': self.appendNote('error: ' + (message.error || 'unknown')); break;
        default: break;   // turn_start and anything newer
      }
      self.pinStatus();
    });
  };

  /**
   * Draw a message that names no turn — a session failure, or a lost process.
   *
   * A `tool_result` is the exception agent-proxy documents: it can outrun the
   * proxy's turn accounting and arrive bare, and it belongs to whichever turn
   * is running.
   */
  Box.prototype.drawUnturned = function (message) {
    if (message.type === 'tool_result') {
      var running = this.replayTurn || this.runningTurn();
      if (running) { running.addToolResult(message); return; }
    }
    if (message.type === 'task_start') { this.startTask(message); return; }
    if (message.type === 'task_end') { this.endTask(message); return; }
    if (message.type === 'error') {
      this.appendNote('error: ' + (message.error || 'unknown'));
    } else if (message.type === 'process_exited') {
      this.appendNote('the agent stopped; the next message starts it again');
    }
  };

  /**
   * Draw a `task_start`, in whichever turn it names or the one running.
   *
   * A task with no turn at all — nothing is running and none is given —
   * is drawn straight into the message list rather than dropped, the same
   * choice `appendNote` makes for a connection-scoped message.
   */
  Box.prototype.startTask = function (message, ownerTurn) {
    var task = message.task || {};
    var block = buildTaskBlock(this.doc, task.kind, message.summary, message.command);
    if (task.id) this.taskBlocks[task.id] = block;
    var turn = ownerTurn || this.replayTurn || this.runningTurn();
    if (turn) turn.addBlock(block);
    else this.messagesEl.appendChild(block);
  };

  /**
   * Close a task's box by id, wherever `startTask` put it.
   *
   * A task not found here is one whose `task_start` this client never saw —
   * it attached mid-task — and becomes a note, the same fallback a stray
   * `tool_result` gets.
   */
  Box.prototype.endTask = function (message) {
    var task = message.task || {};
    var block = task.id ? this.taskBlocks[task.id] : null;
    if (!block) {
      this.appendNote(message.status === 'failed' ? 'task failed (no matching start)'
                                                    : 'task ended (no matching start)');
      return;
    }
    finishTaskBlock(block, message);
    delete this.taskBlocks[task.id];
  };

  /** The one turn currently running, or null when none or several are. */
  Box.prototype.runningTurn = function () {
    var open = Object.keys(this.openTurns);
    return open.length === 1 ? this.turns[open[0]] : null;
  };

  /**
   * This turn's view, created and appended if this is the first word of it.
   *
   * An id whose turn has already ended starts a *new* view rather than
   * reopening the old one. Turn ids are unique per conversation, but a
   * transcript written before they were can repeat one, and drawing the second
   * turn into the first silently loses its question — `setPrompt` will not
   * overwrite a prompt already on screen.
   */
  Box.prototype.turnFor = function (id, kind) {
    var turn = this.turns[id];
    if (turn && turn.ended) turn = null;
    if (!turn) {
      turn = new TurnView(this, id, kind);
      this.turns[id] = turn;
      this.turnOrder.push(id);
      this.messagesEl.appendChild(turn.el);
    }
    return turn;
  };

  /**
   * Replace the screen with a transcript from an `attached` message.
   *
   * Each stored turn is replayed through the same `draw` the live stream uses,
   * so nothing about a restored conversation is drawn by a second code path.
   * The prompt comes from the turn's `user` field, which is where a turn
   * submitted before this client existed keeps it.
   *
   * `replayTurn` stands in for the running turn while this runs: a stored
   * `tool_result` that arrived with no turn of its own belongs to the turn
   * whose events it is being read from, and live that is decided by which turn
   * is open — which nothing is, until the state arrives after this.
   */
  Box.prototype.renderTranscript = function (turns) {
    for (var i = 0; i < turns.length; i++) {
      var stored = turns[i];
      var view = this.turnFor(stored.id, stored.kind);
      view.setPrompt(stored.user);
      this.replayTurn = view;
      var events = stored.events || [];
      for (var j = 0; j < events.length; j++) {
        try { this.draw(events[j]); }
        catch (e) { /* one bad event costs that event, not the transcript */ }
      }
    }
    this.replayTurn = null;
    this.messagesEl.scrollTop = this.messagesEl.scrollHeight;
  };

  /** Empty the screen and everything derived from the old conversation. */
  Box.prototype.reset = function () {
    this.syncInputRequests([]);
    this.messagesEl.textContent = '';
    this.turns = {};
    this.turnOrder = [];
    this.openTurns = {};
    this.cancelling = {};
    this.tasks = {};
    this.taskBlocks = {};
    this.statusEl = null;
    this.thinkingRun = null;
  };

  /**
   * Take the session's live state from an `attached` or `status` message.
   *
   * The server holds this state and the client replaces its own with it
   * — never merges, never accumulates. `attached`
   * reports whether a turn is running but not which, so the open-turn set is
   * derived from the transcript: a turn with no `turn_end` among its events is
   * still going.
   */
  Box.prototype.applyState = function (message) {
    this.processAlive = !!message.process_alive;
    if (message.input_requests) this.syncInputRequests(message.input_requests);
    // `tasks` carries the kinds and `task_ids` does not, so an older server
    // that sends only the ids leaves every task looking like a shell command
    // — which is what every task was when `task_ids` was the whole message.
    this.tasks = {};
    var i;
    if (message.tasks) {
      for (i = 0; i < message.tasks.length; i++) {
        this.tasks[message.tasks[i].id] = message.tasks[i].kind || DEFAULT_TASK_KIND;
      }
    } else {
      var ids = message.task_ids || [];
      for (i = 0; i < ids.length; i++) this.tasks[ids[i]] = DEFAULT_TASK_KIND;
    }

    if (message.turn_ids) {
      this.openTurns = {};
      for (var j = 0; j < message.turn_ids.length; j++) {
        this.openTurns[message.turn_ids[j]] = true;
      }
    } else if (message.turns) {
      this.openTurns = {};
      for (var k = 0; k < message.turns.length; k++) {
        var turn = message.turns[k];
        if (!hasEndEvent(turn)) this.openTurns[turn.id] = true;
      }
    }
    this.refreshComposer();
  };

  /** True when a stored turn's events include the `turn_end` that finished it. */
  function hasEndEvent(turn) {
    var events = turn.events || [];
    for (var i = 0; i < events.length; i++) {
      if (events[i].type === 'turn_end') return true;
    }
    return false;
  }

  /**
   * React to the session being deleted out from under this box.
   *
   * The transcript is gone server-side, so keeping it on screen would show a
   * conversation nobody can continue. The box clears and attaches to a fresh
   * session under the same topic; a host that would rather choose the next one
   * itself listens for `session_closed` and calls `attach` from its handler.
   */
  Box.prototype.handleSessionClosed = function () {
    this.reset();
    this.session = null;
    this.lastSeq = null;
    this.appendNote('this conversation was closed — starting a new one');
    this.sendAttach();
    this.refreshComposer();
  };

  /**
   * Show a message aimed at this connection rather than at the conversation.
   *
   * These carry no `seq` and are the answer to a
   * refused command, so they are shown and then forgotten — recording one
   * would put this tab's complaint in a transcript every tab shares. A refused
   * `submit` also gets the typed text back, since the box cleared the input
   * when it sent it.
   */
  Box.prototype.showConnectionMessage = function (message) {
    if (message.type !== 'error') return;
    this.appendNote(message.error || 'the command failed');
    var form = this.inputForms[message.request];
    if (form) {
      form.sending = false;
      form.error.textContent = message.error || 'The answer was not accepted.';
      this.updateInputForm(form);
      this.send({ type: 'status_query' });
    }
    if (this.pendingText != null && !this.inputEl.value) {
      this.inputEl.value = this.pendingText;
      this.pendingText = null;
      this.refreshComposer();
    }
  };

  /** Add one line of the box's own commentary at the end of the list. */
  Box.prototype.appendNote = function (text) {
    var self = this;
    withScrollAnchor(this.messagesEl, function () {
      self.messagesEl.appendChild(make(self.doc, 'div', 'r2d2-note', text));
      self.pinStatus();
    });
  };

  // ---- structured questions ------------------------------------------------

  /** Build only live forms. Transcript replay never makes an old request actionable. */
  Box.prototype.syncInputRequests = function (requests) {
    var self = this;
    withScrollAnchor(this.messagesEl, function () {
      var live = {};
      for (var i = 0; i < requests.length; i++) {
        var request = requests[i];
        live[request.id] = true;
        var form = self.inputForms[request.id];
        if (!form) {
          form = self.buildInputForm(request);
          self.inputForms[request.id] = form;
          self.questionsEl.appendChild(form.el);
        }
        form.state = request.state || 'pending';
        self.updateInputForm(form);
      }
      for (var id in self.inputForms) {
        if (!live[id]) {
          var stale = self.inputForms[id];
          self.questionsEl.removeChild(stale.el);
          delete self.inputForms[id];
        }
      }
      if (requests.length) {
        self.questionsEl.style.display = '';
        if (!self.questionsEl.parentNode) self.messagesEl.appendChild(self.questionsEl);
        self.pinStatus();
      } else if (self.questionsEl.parentNode) {
        self.questionsEl.parentNode.removeChild(self.questionsEl);
      }
    });
  };

  Box.prototype.updateInputForm = function (form) {
    var disabled = !this.inputReady || form.sending || form.state !== 'pending';
    for (var i = 0; i < form.controls.length; i++) form.controls[i].disabled = disabled;
    form.submit.disabled = disabled;
    form.dismiss.disabled = disabled;
    form.status.textContent = !this.inputReady ? 'Waiting for connection'
      : (form.sending || form.state === 'answering') ? 'Sending answer…' : '';
  };

  Box.prototype.refreshInputForms = function () {
    for (var id in this.inputForms) this.updateInputForm(this.inputForms[id]);
  };

  Box.prototype.buildInputForm = function (request) {
    var self = this;
    var form = {
      el: make(this.doc, 'form', 'r2d2-question-form'), request: request,
      fields: [], controls: [], state: request.state || 'pending', sending: false,
    };
    var permission = request.kind === 'permission';
    form.el.appendChild(make(this.doc, 'div', 'r2d2-question-title',
      permission ? 'Permission requested' : 'The agent has a question'));
    if (permission) {
      var details = make(this.doc, 'pre', 'r2d2-permission-details');
      details.setAttribute('aria-label', 'Operation details');
      details.textContent = JSON.stringify(request.permission || {}, null, 2);
      form.el.appendChild(details);
    }
    if (request.expires_at) {
      form.el.appendChild(make(this.doc, 'div', 'r2d2-question-deadline',
        'Answer by ' + request.expires_at));
    }
    (request.questions || []).forEach(function (question) {
      var field = { question: question, choices: [], text: null, other: null };
      var group = make(self.doc, 'fieldset', 'r2d2-question');
      group.appendChild(make(self.doc, 'legend', 'r2d2-question-header', question.header || 'Question'));
      group.appendChild(make(self.doc, 'p', 'r2d2-question-text', question.question));
      if (question.multi_select) {
        group.appendChild(make(self.doc, 'p', 'r2d2-question-hint', 'Choose one or more answers.'));
      }
      var options = question.options || [];
      options.forEach(function (option) {
        var label = make(self.doc, 'label', 'r2d2-question-option');
        var input = make(self.doc, 'input', 'r2d2-question-choice');
        input.type = question.multi_select ? 'checkbox' : 'radio';
        input.name = request.id + '-' + question.id;
        input.value = option.id;
        label.appendChild(input);
        var copy = make(self.doc, 'span', 'r2d2-question-option-copy');
        copy.appendChild(make(self.doc, 'span', 'r2d2-question-option-label', option.label));
        if (option.description) copy.appendChild(
          make(self.doc, 'span', 'r2d2-question-description', option.description));
        label.appendChild(copy);
        group.appendChild(label);
        field.choices.push(input);
        form.controls.push(input);
        input.addEventListener('change', function () {
          if (input.checked && field.other) field.other.checked = false;
          if (input.checked && field.text) field.text.value = '';
        });
      });
      if (question.allow_text) {
        var label = make(self.doc, 'label', 'r2d2-question-option');
        if (options.length) {
          field.other = make(self.doc, 'input', 'r2d2-question-other');
          field.other.type = 'radio';
          field.other.name = request.id + '-' + question.id;
          label.appendChild(field.other);
          form.controls.push(field.other);
          field.other.addEventListener('change', function () {
            if (field.other.checked) field.choices.forEach(function (choice) { choice.checked = false; });
          });
        }
        label.appendChild(make(self.doc, 'span', '', options.length ? 'Other answer' : 'Your answer'));
        field.text = make(self.doc, 'input', 'r2d2-question-free-text');
        field.text.type = question.secret ? 'password' : 'text';
        field.text.setAttribute('aria-label', question.question);
        field.text.setAttribute('autocomplete', 'off');
        label.appendChild(field.text);
        group.appendChild(label);
        form.controls.push(field.text);
        field.text.addEventListener('input', function () {
          if (field.other) field.other.checked = true;
          field.choices.forEach(function (choice) { choice.checked = false; });
        });
      }
      form.el.appendChild(group);
      form.fields.push(field);
    });
    form.error = make(this.doc, 'div', 'r2d2-question-error');
    form.error.setAttribute('role', 'alert');
    form.el.appendChild(form.error);
    var actions = make(this.doc, 'div', 'r2d2-question-actions');
    form.submit = make(this.doc, 'button', 'r2d2-question-submit',
      permission ? 'Submit decision' : 'Submit answers');
    form.submit.type = 'submit';
    form.dismiss = make(this.doc, 'button', 'r2d2-question-dismiss',
      permission ? 'Deny request' : 'Dismiss');
    form.dismiss.type = 'button';
    form.status = make(this.doc, 'span', 'r2d2-question-status');
    form.status.setAttribute('role', 'status');
    actions.appendChild(form.submit);
    actions.appendChild(form.dismiss);
    actions.appendChild(form.status);
    form.el.appendChild(actions);
    form.el.addEventListener('submit', function (event) {
      event.preventDefault();
      self.sendInputAnswer(form, false);
    });
    form.dismiss.addEventListener('click', function () { self.sendInputAnswer(form, true); });
    return form;
  };

  Box.prototype.sendInputAnswer = function (form, dismiss) {
    if (!this.inputReady || form.sending || form.state !== 'pending') return;
    var command = { type: 'answer', request: form.request.id };
    if (dismiss) command.dismiss = true;
    else {
      command.answers = Object.create(null);
      for (var i = 0; i < form.fields.length; i++) {
        var field = form.fields[i];
        var question = field.question;
        var choices = field.choices.filter(function (choice) { return choice.checked; })
          .map(function (choice) { return choice.value; });
        if (field.text && (!field.other || field.other.checked)) {
          if (!field.text.value.trim()) {
            form.error.textContent = 'Please answer every question.';
            return;
          }
          command.answers[question.id] = { text: field.text.value };
        } else {
          if (!choices.length || (!question.multi_select && choices.length !== 1)) {
            form.error.textContent = 'Please answer every question.';
            return;
          }
          command.answers[question.id] = { choices: choices };
        }
      }
    }
    if (!this.send(command)) {
      form.error.textContent = 'Not connected. Your answer was not sent.';
      return;
    }
    form.error.textContent = '';
    form.sending = true;
    this.updateInputForm(form);
    // Status is also a recovery path if this connection loses the acceptance
    // event. Never retransmit an answer automatically after a disconnect.
    this.send({ type: 'status_query' });
  };

  // ---- the composer ---------------------------------------------------------

  /**
   * Send what is typed, and clear the box for the next thing.
   *
   * Nothing is drawn here. The question appears when the session broadcasts
   * `turn_prompt`, which every attached tab receives — so the tab that typed
   * and the tabs that only watch draw the same conversation from the same
   * message, and a prompt the server refused is never left on screen as though
   * it had been asked.
   */
  Box.prototype.submit = function () {
    var text = this.inputEl.value.trim();
    if (!text || this.inputEl.disabled) return;
    var command = { type: 'submit', text: text };
    if (this.context != null) command.context = this.context;
    if (!this.send(command)) {
      this.appendNote('not connected — the prompt was not sent');
      return;
    }
    this.pendingText = text;
    this.inputEl.value = '';
    this.setContext(null);
    this.refreshComposer();
  };

  /**
   * Ask the session to take back every open turn a person started.
   *
   * One `cancel` per turn, because agent-proxy stops only the turn it is
   * named — a prompt queued behind the running one would otherwise start the
   * moment it stopped, which is not what a person pressing Stop means. A turn
   * already being stopped is not asked again. Nothing is drawn here: the
   * session broadcasts `turn_cancel` once the request is taken, and the
   * turn's own `turn_end` says what came of it. Returns how many were asked.
   */
  Box.prototype.cancel = function () {
    var asked = 0;
    for (var id in this.stoppableTurns()) {
      if (this.send({ type: 'cancel', turn: id })) asked += 1;
    }
    if (!asked && Object.keys(this.openTurns).length) {
      this.appendNote('not connected — the turn was not stopped');
    }
    return asked;
  };

  /**
   * The open turns Stop would act on, id to true.
   *
   * A turn the server says is open but this tab has never drawn — one it
   * attached during — has no known kind and is asked anyway; the server
   * refuses the ones it cannot stop, and a refusal costs one note.
   */
  Box.prototype.stoppableTurns = function () {
    var stoppable = {};
    for (var id in this.openTurns) {
      if (this.cancelling[id]) continue;
      var turn = this.turns[id];
      if (turn && turn.kind !== 'user') continue;
      stoppable[id] = true;
    }
    return stoppable;
  };

  /** True while a task is outstanding that is expected to finish on its own. */
  Box.prototype.hasEndingTask = function () {
    for (var id in this.tasks) {
      if (!ENDLESS_TASK_KINDS[this.tasks[id]]) return true;
    }
    return false;
  };

  /**
   * Enable or disable the composer from the session's state, and say why.
   *
   * The single authority over the input, so nothing else may touch
   * `disabled` — the three producers (a turn here, a turn in another tab, an
   * outstanding background task) cannot then fight over it. Being busy is a
   * property of the session and not of this tab.
   *
   * Only work that will end by itself blocks the input. A monitor may watch
   * for the rest of the conversation, so waiting for one would be waiting
   * forever.
   *
   * Send and Stop share one slot, and `busy && stoppable` is what decides
   * which of them is in it — not `blocked`, and not `busy` alone. Send holds
   * the slot greyed out in every state where stopping is not on offer and
   * typing is not either: a background task with no turn behind it, an unowned
   * turn, or every open turn already being stopped.
   */
  Box.prototype.refreshComposer = function () {
    var busy = Object.keys(this.openTurns).length > 0;
    var waiting = !busy && this.hasEndingTask();
    var blocked = busy || waiting;
    var stoppable = Object.keys(this.stoppableTurns()).length > 0;
    // Every open turn is being stopped: a turn nobody has asked about is
    // still "Working", however many others are on their way out.
    var stopping = busy && !stoppable && Object.keys(this.cancelling).length > 0;

    // Stop replaces Send in the composer's one button slot, and only when it
    // would do something; otherwise Send keeps the slot and `blocked` greys it
    // out. `disabled` is set on both regardless of which is showing, so a host
    // that restyles the slot cannot end up with a live button in a state that
    // did not offer one.
    var showStop = busy && stoppable;
    this.inputEl.disabled = blocked;
    this.sendEl.disabled = blocked;
    this.sendEl.style.display = showStop ? 'none' : '';
    this.stopEl.style.display = showStop ? '' : 'none';
    this.stopEl.disabled = !stoppable;
    if (stopping) this.showStatus('Stopping', false);
    else if (Object.keys(this.inputForms).length) this.showStatus('Waiting for your answer', true);
    else if (busy) this.showStatus('Working', false);
    else if (waiting) this.showStatus('Waiting for background tasks', true);
    else this.hideStatus();
    this.pollStatusWhile(blocked || Object.keys(this.inputForms).length > 0);
  };

  /** Show the working indicator at the foot of the message list. */
  Box.prototype.showStatus = function (text, waiting) {
    if (!this.statusEl) this.statusEl = make(this.doc, 'div', 'r2d2-status');
    this.statusEl.textContent = '';
    var dot = make(this.doc, 'span', 'r2d2-status-dot');
    if (waiting) dot.className += ' r2d2-status-dot-waiting';
    this.statusEl.appendChild(dot);
    this.statusEl.appendChild(make(this.doc, 'span', 'r2d2-status-text', text));
    var self = this;
    withScrollAnchor(this.messagesEl, function () { self.pinStatus(); });
  };

  /** Keep the indicator last in the list, under whatever was just added. */
  Box.prototype.pinStatus = function () {
    if (this.statusEl) this.messagesEl.appendChild(this.statusEl);
  };

  /** Take the working indicator away. */
  Box.prototype.hideStatus = function () {
    if (this.statusEl && this.statusEl.parentNode) {
      this.statusEl.parentNode.removeChild(this.statusEl);
    }
    this.statusEl = null;
  };

  /**
   * Poll the session's status while the composer is blocked, and stop when it is not.
   *
   * The stream already reports every turn and task, so this should never
   * change anything. It exists for the case where it does: a `turn_end` or
   * `task_end` lost to a socket that dropped would otherwise leave the input
   * disabled until the page is reloaded, which is the shape of a bug one of
   * the original implementations has fixed twice.
   */
  Box.prototype.pollStatusWhile = function (blocked) {
    if (!blocked || this.destroyed) {
      if (this.statusTimer) {
        this.clearTimeout(this.statusTimer);
        this.statusTimer = null;
      }
      return;
    }
    if (this.statusTimer) return;
    var self = this;
    var tick = function () {
      self.statusTimer = null;
      if (self.destroyed) return;
      self.send({ type: 'status_query' });
      if (Object.keys(self.openTurns).length || self.hasEndingTask() || Object.keys(self.inputForms).length) {
        self.statusTimer = self.setTimeout(tick, STATUS_POLL_MS);
      }
    };
    this.statusTimer = this.setTimeout(tick, STATUS_POLL_MS);
  };

  // ---- the host-facing API --------------------------------------------------

  /**
   * Attach arbitrary JSON to the next submit, and show it above the input.
   *
   * The text a reader has selected in a document is the motivating case: the
   * host's `build_prompt` hook receives this as its fourth argument and
   * decides what the agent is actually asked. It is cleared once a submit
   * carries it, since the next question is rarely about the same selection.
   */
  Box.prototype.setContext = function (context) {
    this.context = context == null ? null : context;
    if (this.context == null) {
      this.badgeEl.style.display = 'none';
      this.badgeEl.textContent = '';
      return;
    }
    var label = this.options.describeContext
      ? this.options.describeContext(this.context)
      : defaultContextLabel(this.context);
    this.badgeEl.textContent = '';
    this.badgeEl.appendChild(make(this.doc, 'span', 'r2d2-context-text', label));
    var clear = make(this.doc, 'span', 'r2d2-context-clear', '×');
    var self = this;
    clear.addEventListener('click', function () { self.setContext(null); });
    this.badgeEl.appendChild(clear);
    this.badgeEl.style.display = 'flex';
  };

  /** A readable one-line label for a context object the host did not describe. */
  function defaultContextLabel(context) {
    if (typeof context === 'string') return context;
    var file = context && context.file;
    if (typeof file === 'string') {
      var name = file.split('/').pop();
      if (context.startLine) {
        name += ':' + context.startLine;
        if (context.endLine && context.endLine !== context.startLine) {
          name += '-' + context.endLine;
        }
      }
      return name;
    }
    try { return JSON.stringify(context); } catch (e) { return 'context'; }
  }

  /**
   * Call `handler` for every message of this `type`, as delivered.
   *
   * `type` is any server→client message type, plus `connected` and
   * `disconnected`. Handlers receive the message unwrapped, because there is
   * nothing to unwrap — a host watching for its own tool
   * reads `message.tool` and `message.is_error` straight off it.
   */
  Box.prototype.on = function (type, handler) {
    (this.handlers[type] = this.handlers[type] || []).push(handler);
    return this;
  };

  /** Stop calling `handler` for `type`. */
  Box.prototype.off = function (type, handler) {
    var list = this.handlers[type] || [];
    var at = list.indexOf(handler);
    if (at >= 0) list.splice(at, 1);
    return this;
  };

  /**
   * Run the host's handlers for one message.
   *
   * A handler that throws is logged and the rest still run: a host's worklog
   * refresh failing must not stop the panel drawing the conversation.
   */
  Box.prototype.emit = function (type, message) {
    var list = this.handlers[type] || [];
    for (var i = 0; i < list.length; i++) {
      try { list[i](message); }
      catch (e) {
        if (this.doc.defaultView && this.doc.defaultView.console) {
          this.doc.defaultView.console.error('r2d2box: a ' + type + ' handler failed', e);
        }
      }
    }
  };

  /**
   * Render Markdown into `el`, sanitized — or as plain text if it cannot be.
   *
   * The one place in the box that writes `innerHTML`.
   * `marked` and DOMPurify are vendored beside this file but a host includes
   * them itself, so both are checked every time: with either missing the text
   * is shown verbatim rather than trusted to the browser's parser.
   */
  Box.prototype.renderMarkdownInto = function (el, markdown) {
    var marked = this.options.marked || globalIn(this.doc, 'marked');
    var purify = this.options.DOMPurify || globalIn(this.doc, 'DOMPurify');
    if (!marked || !purify || !marked.parse || !purify.sanitize) {
      el.textContent = markdown;
      return;
    }
    el.innerHTML = purify.sanitize(marked.parse(markdown, { gfm: true, breaks: true }));
  };

  /**
   * Close the socket, stop every timer, and empty the element.
   *
   * A host calls this when the panel goes away — a closed tab, a page the
   * reader navigated off. The conversation itself is untouched: a turn in
   * flight runs to completion server-side and is waiting in the transcript for
   * whoever attaches next.
   */
  Box.prototype.destroy = function () {
    this.destroyed = true;
    if (this.reconnectTimer) this.clearTimeout(this.reconnectTimer);
    if (this.statusTimer) this.clearTimeout(this.statusTimer);
    this.reconnectTimer = this.statusTimer = null;
    var socket = this.socket;
    this.socket = null;
    if (socket) {
      socket.onclose = socket.onmessage = socket.onopen = socket.onerror = null;
      try { socket.close(); } catch (e) { /* already gone */ }
    }
    this.handlers = {};
    this.el.textContent = '';
    this.el.className = this.el.className.replace(/\br2d2-box\b/, '').trim();
  };

  // Timers go through the mount element's own window, so a test can drive the
  // reconnect backoff and the status poll without waiting out real seconds.
  Box.prototype.setTimeout = function (fn, ms) {
    var view = this.doc.defaultView;
    return (view && view.setTimeout ? view.setTimeout : setTimeout)(fn, ms);
  };

  Box.prototype.clearTimeout = function (handle) {
    var view = this.doc.defaultView;
    (view && view.clearTimeout ? view.clearTimeout : clearTimeout)(handle);
  };

  /**
   * Mount a chat box into `element` and return it.
   *
   * The element is the host's; everything inside it becomes the box's. See
   * `Box` for the options.
   */
  function mount(element, options) {
    if (!element) throw new Error('R2D2Box.mount needs an element to mount into');
    return new Box(element, options || {});
  }

  return { mount: mount, VISIBLE_BLOCKS: VISIBLE_BLOCKS };
});
