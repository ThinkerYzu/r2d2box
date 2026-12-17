// The chat box, driven through the DOM the way a person and a server drive it.
//
// Every test here mounts a real `r2d2box.js` on `tests/js/minidom.js` and a
// fake socket, so what is exercised is the shipped file rather than a copy of
// its logic. The rules being pinned are the four in that file's header — the
// server owns the composer, `attached` replaces rather than merges, a message
// with no `seq` belongs to the connection, and markdown is sanitized — plus
// the rendering itself.

'use strict';

const {
  mountBox, fakeMarkdown, broadcast, turn, ok, equal, includes, textsOf, FakeSocket,
} = require('./harness');

// ---- mounting ---------------------------------------------------------------

test('mount lays out a message list and a composer inside the host element', () => {
  const { element } = mountBox();

  ok(element.classList.contains('r2d2-box'), 'the mount element is the box root');
  ok(element.querySelector('.r2d2-messages'), 'there is a message list');
  ok(element.querySelector('.r2d2-input'), 'there is an input');
  ok(element.querySelector('.r2d2-send'), 'there is a send button');
});

test('mounting attaches to the topic and session it was given', () => {
  const { socket } = mountBox({ attached: false });

  equal(socket.lastSent, { type: 'attach', topic: 'bug-1992198', session: 's1' },
    'the attach names both keys');
});

test('a box with no session asks for one instead of naming it', () => {
  const { socket, box } = mountBox({ session: null, attached: false });

  equal(socket.lastSent, { type: 'attach', topic: 'bug-1992198' },
    'no session is named');

  socket.deliver({
    type: 'attached', topic: 'bug-1992198', session: 'freshly-made', seq: 0,
    turns: [], turn_active: false, task_ids: [], process_alive: true,
  });
  equal(box.session, 'freshly-made', 'the name comes back in the answer');
});

// ---- one turn ---------------------------------------------------------------

test('a turn draws the question, the answer, and the tools in between', () => {
  const { socket, element } = mountBox(fakeMarkdown());

  socket.deliver(broadcast(1, { type: 'turn_prompt', turn: turn('t-1'), text: 'why does it crash?' }));
  socket.deliver(broadcast(2, { type: 'turn_start', turn: turn('t-1') }));
  socket.deliver(broadcast(3, { type: 'text', turn: turn('t-1'), text: 'Looking at it.' }));
  socket.deliver(broadcast(4, {
    type: 'tool_use', turn: turn('t-1'), tool: 'Read',
    input: { file_path: '/etc/hostname' }, tool_use_id: 'tu-1',
  }));
  socket.deliver(broadcast(5, {
    type: 'tool_result', turn: turn('t-1'), tool_use_id: 'tu-1',
    content: 'r2d2', is_error: false,
  }));
  socket.deliver(broadcast(6, {
    type: 'turn_end', turn: turn('t-1'), basis: 'marker:turn_duration', outcome: 'success',
  }));

  equal(textsOf(element, '.r2d2-message-user .r2d2-content'), ['why does it crash?'],
    'the question is on screen');
  includes(element.querySelector('.r2d2-markdown').innerHTML, 'Looking at it.',
    'the answer is rendered');
  equal(textsOf(element, '.r2d2-tool-name'), ['Read'], 'the tool call is shown by name');
  equal(textsOf(element, '.r2d2-tool-result'), ['r2d2'], 'its result is inside the block');
  ok(element.querySelector('.r2d2-tool').classList.contains('r2d2-tool-ok'),
    'a tool that succeeded says so');
});

test('a failed tool is marked, and its result still lands in its own block', () => {
  const { socket, element } = mountBox(fakeMarkdown());

  socket.deliver(broadcast(1, {
    type: 'tool_use', turn: turn('t-1'), tool: 'Bash',
    input: { command: 'false' }, tool_use_id: 'tu-1',
  }));
  socket.deliver(broadcast(2, {
    type: 'tool_result', turn: turn('t-1'), tool_use_id: 'tu-1',
    content: [{ type: 'text', text: 'exit 1' }], is_error: true,
  }));

  const block = element.querySelector('.r2d2-tool');
  ok(block.classList.contains('r2d2-tool-error'), 'the block is marked failed');
  equal(textsOf(element, '.r2d2-tool-result'), ['exit 1'], 'a content list is flattened to text');
});

test('a codex tool call is summarized by what it acts on', () => {
  const { socket, element } = mountBox(fakeMarkdown());

  socket.deliver(broadcast(1, {
    type: 'tool_use', turn: turn('t-1'), tool: 'fileChange', tool_use_id: 'fc-1',
    input: { changes: [{ path: 'a.txt', kind: 'add' }, { path: 'b.txt', kind: 'update' }] },
  }));
  socket.deliver(broadcast(2, {
    type: 'tool_use', turn: turn('t-1'), tool: 'mcpToolCall', tool_use_id: 'mcp-1',
    input: { server: 'notes', tool: 'worklog_append', arguments: { text: 'hi' } },
  }));
  socket.deliver(broadcast(3, {
    type: 'tool_use', turn: turn('t-1'), tool: 'webSearch', tool_use_id: 'ws-1',
    input: { query: 'wayland fractional scaling' },
  }));

  equal(textsOf(element, '.r2d2-tool-summary'),
    ['a.txt, b.txt', 'notes.worklog_append', 'wayland fractional scaling'],
    'each header names its files, its tool, or its query rather than raw JSON');
});

test('a tool_result that names no turn lands in the turn that is running', () => {
  const { socket, element } = mountBox(fakeMarkdown());

  socket.deliver(broadcast(1, { type: 'turn_start', turn: turn('t-1') }));
  socket.deliver(broadcast(2, {
    type: 'tool_use', turn: turn('t-1'), tool: 'Read', input: {}, tool_use_id: 'tu-1',
  }));
  socket.deliver(broadcast(3, { type: 'tool_result', tool_use_id: 'tu-1', content: 'found it' }));

  equal(textsOf(element, '.r2d2-tool-result'), ['found it'],
    'the bare result found its call anyway');
});

test('an unowned turn is drawn as a background turn, not as a reply', () => {
  const { socket, element } = mountBox(fakeMarkdown());

  socket.deliver(broadcast(1, { type: 'turn_start', turn: turn('t-bg', 'unowned') }));
  socket.deliver(broadcast(2, { type: 'text', turn: turn('t-bg', 'unowned'), text: 'the build finished' }));

  ok(element.querySelector('.r2d2-message-background'), 'it has its own style');
  equal(textsOf(element, '.r2d2-message-background .r2d2-role'), ['Background task'],
    'and its own label');
});

test('consecutive thinking fragments extend the first block until interrupted', () => {
  const { socket, element } = mountBox();
  const current = turn('t-1');
  const thinking = (seq, text, owner = current) =>
    socket.deliver(broadcast(seq, { type: 'thinking', turn: owner, text }));

  thinking(1, 'Check');
  const header = element.querySelector('.r2d2-thinking-header');
  header.dispatch('click');
  thinking(2, 'ing');
  thinking(3, ' the file.\n');
  thinking(4, 'Next step.');
  equal(textsOf(element, '.r2d2-thinking-body'), ['Checking the file.\nNext step.'],
    'fragments append in order with their original whitespace');
  ok(element.querySelector('.r2d2-thinking').classList.contains('r2d2-expanded'),
    'appending preserves expansion');
  equal(element.querySelector('.r2d2-fold'), null, 'the run counts as one block');

  socket.deliver(broadcast(5, { type: 'text', turn: current, text: 'An answer' }));
  thinking(6, 'After text.');
  socket.deliver(broadcast(7, { type: 'tool_result', content: 'No matching call' }));
  thinking(8, 'After tool output.');
  thinking(9, 'Another turn.', turn('t-2'));
  thinking(10, 'Back to the first turn.');
  const [firstTurn, secondTurn] = element.querySelectorAll('.r2d2-message-assistant');
  equal(textsOf(firstTurn, '.r2d2-thinking-body'), [
    'Checking the file.\nNext step.', 'After text.', 'After tool output.', 'Back to the first turn.',
  ], 'text, tool output, and a change of turn each end the current run');
  equal(textsOf(secondTurn, '.r2d2-thinking-body'), ['Another turn.'],
    'the other turn has its own Thinking block');
});

test('thinking replay respects sequence gaps and can continue with a live fragment', () => {
  const current = turn('t-1');
  const thinking = (seq, text) => broadcast(seq, { type: 'thinking', turn: current, text });
  const { socket, element } = mountBox({
    state: { seq: 4, turn_active: true },
    transcript: [{
      id: 't-1', kind: 'user', events: [
        thinking(1, 'First run.'), thinking(3, 'Second'), thinking(4, ' run'),
      ],
    }],
  });

  equal(textsOf(element, '.r2d2-thinking-body'), ['First run.', 'Second run'],
    'the sequence gap splits the Thinking blocks on replay');
  socket.deliver(thinking(5, '.'));
  equal(textsOf(element, '.r2d2-thinking-body'), ['First run.', 'Second run.'],
    'the first live fragment can extend the last replayed block');
});

test('older tool and thinking blocks fold away once there are too many', () => {
  const { socket, element } = mountBox(fakeMarkdown());

  for (let i = 1; i <= 5; i++) {
    socket.deliver(broadcast(i, {
      type: 'tool_use', turn: turn('t-1'), tool: 'Read', input: {}, tool_use_id: 'tu-' + i,
    }));
  }

  const fold = element.querySelector('.r2d2-fold');
  ok(fold, 'a fold container appeared');
  equal(fold.querySelectorAll('.r2d2-tool').length, 2, 'the two oldest are inside it');
  includes(fold.firstChild.textContent, '2 older items', 'the toggle says how many');

  fold.firstChild.dispatch('click');
  ok(fold.classList.contains('r2d2-expanded'), 'clicking the toggle opens it');
  includes(fold.firstChild.textContent, 'Hide 2 older items', 'and the label follows');
});

test('the fold sits against the visible blocks even when prose landed between them', () => {
  const { socket, element } = mountBox(fakeMarkdown());

  // A turn that calls a tool, answers, then calls four more: the prose element
  // is created at the second message and so ends up between the first block and
  // the rest, which is the arrangement that used to strand the fold above it.
  socket.deliver(broadcast(1, {
    type: 'tool_use', turn: turn('t-1'), tool: 'Read', input: {}, tool_use_id: 'tu-1',
  }));
  socket.deliver(broadcast(2, { type: 'text', turn: turn('t-1'), text: 'Looking at it.' }));
  for (let i = 2; i <= 5; i++) {
    socket.deliver(broadcast(i + 1, {
      type: 'tool_use', turn: turn('t-1'), tool: 'Read', input: {}, tool_use_id: 'tu-' + i,
    }));
  }

  const blocks = element.querySelector('.r2d2-message-assistant').children;
  const at = blocks.indexOf(element.querySelector('.r2d2-fold'));
  ok(blocks[at + 1].classList.contains('r2d2-tool'),
    'the fold is followed by the oldest block still visible');
  ok(blocks[at - 1].classList.contains('r2d2-markdown'),
    'and the prose it moved past is above it');
});

// ---- the composer, whose state is the session's -----------------------------

test('the composer is blocked while a turn runs and freed when it ends', () => {
  const { socket, element } = mountBox();
  const input = element.querySelector('.r2d2-input');

  socket.deliver(broadcast(1, { type: 'turn_start', turn: turn('t-1') }));
  ok(input.disabled, 'a running turn blocks the input');
  equal(textsOf(element, '.r2d2-status-text'), ['Working'], 'and says why');

  socket.deliver(broadcast(2, { type: 'turn_end', turn: turn('t-1'), outcome: 'success' }));
  ok(!input.disabled, 'the end of the turn frees it');
  equal(element.querySelector('.r2d2-status'), null, 'and takes the indicator away');
});

test('a turn another tab started blocks this tab too', () => {
  const { socket, element } = mountBox();

  // Nothing was typed here: this is what fan-out looks like from the tab that
  // is only watching.
  socket.deliver(broadcast(1, { type: 'turn_prompt', turn: turn('t-1'), text: 'from the other tab' }));
  socket.deliver(broadcast(2, { type: 'turn_start', turn: turn('t-1') }));

  ok(element.querySelector('.r2d2-input').disabled, 'the input is blocked');
  equal(textsOf(element, '.r2d2-message-user .r2d2-content'), ['from the other tab'],
    'and the question it never typed is on screen');
});

test('an outstanding background task keeps the composer blocked after the turn ends', () => {
  const { socket, element } = mountBox();
  const input = element.querySelector('.r2d2-input');

  socket.deliver(broadcast(1, { type: 'turn_start', turn: turn('t-1') }));
  socket.deliver(broadcast(2, { type: 'task_start', turn: turn('t-1'), task: { id: 'bash_3' } }));
  socket.deliver(broadcast(3, { type: 'turn_end', turn: turn('t-1'), outcome: 'success' }));

  ok(input.disabled, 'the task is still running, so the input stays blocked');
  equal(textsOf(element, '.r2d2-status-text'), ['Waiting for background tasks'], 'and says so');

  socket.deliver(broadcast(4, { type: 'task_end', task: { id: 'bash_3' }, exit_code: 0 }));
  ok(!input.disabled, 'the last task finishing frees it');
});

test('the task set comes from the server and is replaced, never accumulated', () => {
  // a task that finished while this client was away must
  // not leave the input blocked until a reload.
  const { socket, element } = mountBox();
  socket.deliver(broadcast(1, { type: 'task_start', task: { id: 'bash_3' } }));
  ok(element.querySelector('.r2d2-input').disabled, 'blocked by the task it saw start');

  socket.deliver({
    type: 'status', topic: 'bug-1992198', session: 's1', seq: 1,
    turn_active: false, turn_ids: [], task_ids: [], process_alive: true,
  });

  ok(!element.querySelector('.r2d2-input').disabled,
    'the server says nothing is outstanding, so nothing is');
});

test('a monitor never blocks the composer, however long it watches', () => {
  // the input would otherwise be disabled for the rest of the
  // conversation, since a monitor ends only when something stops it.
  const { socket, element } = mountBox();
  const input = element.querySelector('.r2d2-input');

  socket.deliver(broadcast(1, { type: 'turn_start', turn: turn('t-1') }));
  socket.deliver(broadcast(2, {
    type: 'task_start', turn: turn('t-1'), task: { id: 'mon_1', kind: 'monitor' },
  }));
  socket.deliver(broadcast(3, { type: 'turn_end', turn: turn('t-1'), outcome: 'success' }));

  ok(!input.disabled, 'the watch is running and the person can still type');
  equal(textsOf(element, '.r2d2-status-text'), [], 'and nothing claims to be waiting');
});

test('a subagent blocks the composer the way a shell command does', () => {
  const { socket, element } = mountBox();
  const input = element.querySelector('.r2d2-input');

  socket.deliver(broadcast(1, { type: 'turn_start', turn: turn('t-1') }));
  socket.deliver(broadcast(2, {
    type: 'task_start', turn: turn('t-1'), task: { id: 'sub_1', kind: 'agent' },
  }));
  socket.deliver(broadcast(3, { type: 'turn_end', turn: turn('t-1'), outcome: 'success' }));

  ok(input.disabled, 'a subagent is work that ends, so the input waits for it');
});

test('a monitor beside a shell command still lets the shell command block', () => {
  const { socket, element } = mountBox();
  const input = element.querySelector('.r2d2-input');

  socket.deliver(broadcast(1, { type: 'task_start', task: { id: 'mon_1', kind: 'monitor' } }));
  socket.deliver(broadcast(2, { type: 'task_start', task: { id: 'bash_3', kind: 'shell' } }));
  ok(input.disabled, 'blocked by the command, not by the watch');

  socket.deliver(broadcast(3, { type: 'task_end', task: { id: 'bash_3' }, exit_code: 0 }));
  ok(!input.disabled, 'the command finishing frees it, with the watch still running');
});

test('the task kinds come from the server state, not only from the stream', () => {
  const { socket, element } = mountBox();
  socket.deliver(broadcast(1, { type: 'task_start', task: { id: 'bash_3' } }));
  ok(element.querySelector('.r2d2-input').disabled, 'blocked by the task it saw start');

  socket.deliver({
    type: 'status', topic: 'bug-1992198', session: 's1', seq: 1,
    turn_active: false, turn_ids: [], task_ids: ['mon_1'],
    tasks: [{ id: 'mon_1', kind: 'monitor' }], process_alive: true,
  });

  ok(!element.querySelector('.r2d2-input').disabled,
    'the only thing outstanding is a watch, so the input is free');
});

test('a server that sends no kinds leaves every task blocking, as it always did', () => {
  const { socket, element } = mountBox();
  // One broadcast first, so the `status` below does not read as a `seq` gap
  // and send the box off to re-attach instead of applying the state.
  socket.deliver(broadcast(1, { type: 'task_start', task: { id: 'bash_3' } }));
  socket.deliver({
    type: 'status', topic: 'bug-1992198', session: 's1', seq: 1,
    turn_active: false, turn_ids: [], task_ids: ['bash_3'], process_alive: true,
  });

  ok(element.querySelector('.r2d2-input').disabled,
    'no kinds means the old vocabulary, where every task was a shell command');
});


test('submitting sends the text and clears the input without drawing anything', () => {
  const { socket, element, box } = mountBox();
  const input = element.querySelector('.r2d2-input');
  box.setContext({ file: 'DESIGN.md', startLine: 12 });

  input.value = '  why does it crash?  ';
  element.querySelector('.r2d2-send').dispatch('click');

  equal(socket.lastSent, {
    type: 'submit', text: 'why does it crash?', context: { file: 'DESIGN.md', startLine: 12 },
  }, 'the trimmed text and the context go out together');
  equal(input.value, '', 'the input is cleared');
  equal(element.querySelectorAll('.r2d2-message-user').length, 0,
    'nothing is drawn until the session broadcasts the prompt');
});

test('Enter sends and Shift+Enter does not', () => {
  const { socket, element } = mountBox();
  const input = element.querySelector('.r2d2-input');

  input.value = 'first';
  input.dispatch('keydown', { key: 'Enter', shiftKey: true });
  equal(socket.ofType('submit').length, 0, 'Shift+Enter is a newline');

  input.dispatch('keydown', { key: 'Enter' });
  equal(socket.ofType('submit').length, 1, 'Enter sends');
});

test('the context badge shows what will ride along, and clears with the submit', () => {
  const { element, box } = mountBox();

  box.setContext({ file: 'src/widget/DESIGN.md', startLine: 12, endLine: 20 });
  equal(textsOf(element, '.r2d2-context-text'), ['DESIGN.md:12-20'], 'the badge names the selection');

  element.querySelector('.r2d2-input').value = 'what is this?';
  element.querySelector('.r2d2-send').dispatch('click');
  equal(box.context, null, 'sending consumes the context');
  equal(element.querySelector('.r2d2-context-text'), null, 'and the badge goes');
});

// ---- background task blocks --------------------------------------------------

test('a running task is drawn unfolded, and folds once it ends', () => {
  const { socket, element } = mountBox();

  socket.deliver(broadcast(1, { type: 'turn_start', turn: turn('t-1') }));
  socket.deliver(broadcast(2, {
    type: 'task_start', turn: turn('t-1'), task: { id: 'bash_3', kind: 'shell' },
    command: 'grep -rn load_timeout_id .',
  }));

  const block = element.querySelector('.r2d2-task');
  ok(block.classList.contains('r2d2-expanded'), 'a running task starts open');
  equal(textsOf(element, '.r2d2-task-command'), ['grep -rn load_timeout_id .'],
    'its command is on screen without a click');
  equal(textsOf(element, '.r2d2-task-kind'), ['Shell command'], 'and its kind is labelled');

  socket.deliver(broadcast(3, {
    type: 'task_end', task: { id: 'bash_3', kind: 'shell' }, status: 'completed',
    exit_code: 0, output: 'no matches',
  }));

  ok(!block.classList.contains('r2d2-expanded'), 'it folds once the work is done');
  ok(block.classList.contains('r2d2-task-ok'), 'and says it succeeded');
  equal(textsOf(element, '.r2d2-task-output'), ['no matches'], 'its output is inside the block');
});

test('a failed task is marked, and a killed or stopped one is neither ok nor an error', () => {
  const { socket, element } = mountBox();

  socket.deliver(broadcast(1, { type: 'task_start', turn: turn('t-1'), task: { id: 'a', kind: 'shell' } }));
  socket.deliver(broadcast(2, { type: 'task_end', task: { id: 'a' }, status: 'failed' }));
  ok(element.querySelector('.r2d2-task').classList.contains('r2d2-task-error'),
    'failed reads as an error');

  socket.deliver(broadcast(3, { type: 'task_start', turn: turn('t-1'), task: { id: 'b', kind: 'monitor' } }));
  socket.deliver(broadcast(4, { type: 'task_end', task: { id: 'b' }, status: 'stopped' }));
  const stopped = element.querySelectorAll('.r2d2-task')[1];
  ok(!stopped.classList.contains('r2d2-task-ok') && !stopped.classList.contains('r2d2-task-error'),
    'a deliberate stop is not colored as either a success or a failure');
});

test('a monitor with no command shows its kind, and its task_end needs no matching turn', () => {
  const { socket, element } = mountBox();

  socket.deliver(broadcast(1, {
    type: 'task_start', turn: turn('t-1'), task: { id: 'mon_1', kind: 'monitor' },
    summary: 'watching build.log',
  }));
  equal(textsOf(element, '.r2d2-task-kind'), ['Monitor'], 'labelled as a monitor');
  equal(textsOf(element, '.r2d2-task-summary'), ['watching build.log'], 'the summary stands in for a command');
  equal(element.querySelectorAll('.r2d2-task-command').length, 0, 'there is no command to show');

  // No `turn` at all: a monitor's task_end routinely arrives long after the
  // turn that started it has ended.
  socket.deliver(broadcast(2, { type: 'task_end', task: { id: 'mon_1' }, status: 'stopped' }));
  ok(!element.querySelector('.r2d2-task').classList.contains('r2d2-expanded'),
    'the same block is found and folded, turn or no turn');
});

test('a task_end with no matching start becomes a note, like a stray tool_result', () => {
  const { socket, element } = mountBox();

  socket.deliver(broadcast(1, { type: 'task_end', task: { id: 'never-seen' }, status: 'failed' }));

  equal(element.querySelectorAll('.r2d2-task').length, 0, 'nothing to fold');
  equal(textsOf(element, '.r2d2-note'), ['task failed (no matching start)'],
    'it reads as a note instead of vanishing');
});

test('a task with no turn running is drawn straight into the list', () => {
  const { socket, element } = mountBox();

  socket.deliver(broadcast(1, { type: 'task_start', task: { id: 'bash_3' }, command: 'ls' }));

  equal(textsOf(element, '.r2d2-task-command'), ['ls'], 'drawn even with no turn to attach to');
});

// ---- attaching, resyncing, and the numbers that decide -----------------------

test('an attached message replaces the screen rather than adding to it', () => {
  const { socket, element } = mountBox(Object.assign(fakeMarkdown(), {
    transcript: [{ id: 't-1', kind: 'user', user: 'the first question', events: [] }],
  }));
  equal(textsOf(element, '.r2d2-message-user .r2d2-content'), ['the first question'],
    'the stored turn is drawn');

  socket.deliver({
    type: 'attached', topic: 'bug-1992198', session: 's1', seq: 0,
    turns: [{ id: 't-9', kind: 'user', user: 'a different conversation', events: [] }],
    turn_active: false, task_ids: [], process_alive: true,
  });

  equal(textsOf(element, '.r2d2-message-user .r2d2-content'), ['a different conversation'],
    'the second attach replaced the first, it did not merge into it');
});

test('a stored turn replays through the same rendering as a live one', () => {
  const { element } = mountBox(Object.assign(fakeMarkdown(), {
    transcript: [{
      id: 't-1', kind: 'user', user: 'why does it crash?', outcome: 'success',
      events: [
        broadcast(1, { type: 'turn_start', turn: turn('t-1') }),
        broadcast(2, { type: 'text', turn: turn('t-1'), text: 'Because of the resize.' }),
        broadcast(3, {
          type: 'tool_use', turn: turn('t-1'), tool: 'Grep', input: { pattern: 'resize' },
          tool_use_id: 'tu-1',
        }),
        broadcast(4, { type: 'tool_result', turn: turn('t-1'), tool_use_id: 'tu-1', content: 'one hit' }),
        broadcast(5, { type: 'turn_end', turn: turn('t-1'), outcome: 'success' }),
      ],
    }],
  }));

  equal(textsOf(element, '.r2d2-message-user .r2d2-content'), ['why does it crash?'], 'the question');
  includes(element.querySelector('.r2d2-markdown').innerHTML, 'Because of the resize.', 'the answer');
  equal(textsOf(element, '.r2d2-tool-result'), ['one hit'], 'and the tool call it made');
});

test('a transcript that repeats a turn id draws both turns, not one', () => {
  // What a conversation stored before turn ids were the session's own looks
  // like: agent-proxy numbered turns per process, so the turn after a respawn
  // is `t-1` again. Reusing the first turn's view would drop the second
  // question entirely and run both answers together.
  const stored = (user, answer) => ({
    id: 't-1', kind: 'user', user, outcome: 'success',
    events: [
      { type: 'turn_start', turn: turn('t-1') },
      { type: 'text', turn: turn('t-1'), text: answer },
      { type: 'turn_end', turn: turn('t-1'), outcome: 'success' },
    ],
  });
  const { element } = mountBox(Object.assign(fakeMarkdown(), {
    transcript: [stored('before the restart', 'first answer'),
                 stored('after the restart', 'second answer')],
  }));

  equal(textsOf(element, '.r2d2-message-user .r2d2-content'),
    ['before the restart', 'after the restart'], 'both questions are on screen');
  equal(element.querySelectorAll('.r2d2-markdown').map((el) => el.innerHTML),
    ['<p>first answer</p>', '<p>second answer</p>'],
    'and each answer is under its own question, not run together in one block');
});

test('a live turn reusing an ended turn id draws its own question', () => {
  const { socket, element } = mountBox(fakeMarkdown());
  const play = (from, question, answer) => {
    socket.deliver(broadcast(from, { type: 'turn_prompt', turn: turn('t-1'), text: question }));
    socket.deliver(broadcast(from + 1, { type: 'turn_start', turn: turn('t-1') }));
    socket.deliver(broadcast(from + 2, { type: 'text', turn: turn('t-1'), text: answer }));
    socket.deliver(broadcast(from + 3, { type: 'turn_end', turn: turn('t-1'), outcome: 'success' }));
  };

  play(1, 'before the restart', 'first answer');
  socket.deliver(broadcast(5, { type: 'process_exited', code: 0 }));
  play(6, 'after the restart', 'second answer');

  equal(textsOf(element, '.r2d2-message-user .r2d2-content'),
    ['before the restart', 'after the restart'], 'the second question was drawn too');
});

test('a turn still running when the client attaches leaves the composer blocked', () => {
  const { element } = mountBox({
    transcript: [{
      id: 't-1', kind: 'user', user: 'a long one', events: [
        broadcast(1, { type: 'turn_start', turn: turn('t-1') }),
      ],
    }],
    state: { turn_active: true, process_alive: true },
  });

  ok(element.querySelector('.r2d2-input').disabled,
    'the transcript shows a turn with no end, so it is still running');
});

test('a gap in seq makes the box ask for the conversation again', () => {
  const { socket } = mountBox();

  socket.deliver(broadcast(1, { type: 'turn_start', turn: turn('t-1') }));
  socket.deliver(broadcast(5, { type: 'text', turn: turn('t-1'), text: 'a message that lost three' }));

  equal(socket.ofType('attach').length, 2, 'it re-attached');
  socket.deliver(broadcast(7, { type: 'text', turn: turn('t-1'), text: 'still nothing' }));
  equal(socket.ofType('attach').length, 2, 'and does not storm while the answer is on its way');
});

test('a status ahead of what we have read is also a lost message', () => {
  const { socket } = mountBox();
  socket.deliver(broadcast(1, { type: 'turn_start', turn: turn('t-1') }));

  socket.deliver({
    type: 'status', topic: 'bug-1992198', session: 's1', seq: 4,
    turn_active: true, turn_ids: ['t-1'], task_ids: [], process_alive: true,
  });

  equal(socket.ofType('attach').length, 2,
    'the session has broadcast three messages this client never saw');
});

test('a connection-scoped error is shown but never joins the conversation', () => {
  const { socket, element } = mountBox();

  socket.deliver({
    type: 'error', scope: 'connection', topic: 'bug-1992198', session: 's1',
    error: 'the prompt was not accepted: session closed',
  });

  equal(textsOf(element, '.r2d2-note'), ['the prompt was not accepted: session closed'],
    'the reader is told');
  equal(element.querySelectorAll('.r2d2-message').length, 0, 'but no turn was invented for it');
});

test('a refused submit gives the typed text back', () => {
  const { socket, element } = mountBox();
  const input = element.querySelector('.r2d2-input');

  input.value = 'what host is this?';
  element.querySelector('.r2d2-send').dispatch('click');
  equal(input.value, '', 'sent, so the box is empty');

  socket.deliver({
    type: 'error', scope: 'connection', topic: 'bug-1992198', session: 's1',
    error: 'the prompt was not accepted',
  });

  equal(input.value, 'what host is this?', 'the question is back where it can be re-sent');
});

// ---- stopping a turn --------------------------------------------------------

test('Stop appears with a running turn and asks the session to take it back', () => {
  const { socket, element } = mountBox();
  const stop = element.querySelector('.r2d2-stop');
  equal(stop.style.display, 'none', 'nothing to stop, so no button');

  socket.deliver(broadcast(1, { type: 'turn_start', turn: turn('t-1') }));
  equal(stop.style.display, '', 'a running turn shows it');
  ok(!stop.disabled, 'and it is live');

  stop.dispatch('click');
  equal(socket.lastSent, { type: 'cancel', turn: 't-1' }, 'the turn is named by its id');
  equal(textsOf(element, '.r2d2-status-text'), ['Working'],
    'the click draws nothing: stopping is the server\'s word, not the tab\'s');
  ok(!stop.disabled, 'so the button is not spent by the click either');
});

test('turn_cancel says Stopping in every tab, and the cancelled ending frees the composer', () => {
  const { socket, element } = mountBox();
  const stop = element.querySelector('.r2d2-stop');
  const input = element.querySelector('.r2d2-input');

  // Nothing was clicked here: the other tab asked, and this one only watches.
  socket.deliver(broadcast(1, { type: 'turn_start', turn: turn('t-1') }));
  socket.deliver(broadcast(2, { type: 'turn_cancel', turn: turn('t-1') }));
  equal(textsOf(element, '.r2d2-status-text'), ['Stopping'], 'the broadcast is what says so');
  ok(stop.disabled, 'a turn already being stopped is not asked again');
  equal(stop.style.display, 'none', 'so Stop gives the slot back');
  const send = element.querySelector('.r2d2-send');
  ok(send.style.display !== 'none' && send.disabled, 'to a greyed Send: nothing to stop, nothing to type');
  ok(input.disabled, 'and the composer stays blocked until the turn really ends');

  socket.deliver(broadcast(3, {
    type: 'turn_end', turn: turn('t-1'), basis: 'marker:interrupted', outcome: 'cancelled',
  }));
  ok(!input.disabled, 'the turn_end frees it');
  equal(stop.style.display, 'none', 'and takes Stop away');
  const message = element.querySelector('.r2d2-message');
  ok(message.classList.contains('r2d2-turn-cancelled'), 'the turn is marked cancelled');
  ok(!message.classList.contains('r2d2-turn-failed'), 'not failed');
  equal(textsOf(element, '.r2d2-note'), ['turn cancelled'], 'and says so');
});

test('a turn blocks the composer from its prompt, so Stop can withdraw it before it runs', () => {
  const { socket, element } = mountBox();
  const input = element.querySelector('.r2d2-input');

  socket.deliver(broadcast(1, { type: 'turn_prompt', turn: turn('t-1'), text: 'count to a million' }));
  ok(input.disabled, 'acknowledged is open: the server has held the turn since the ack');

  element.querySelector('.r2d2-stop').dispatch('click');
  equal(socket.ofType('cancel'), [{ type: 'cancel', turn: 't-1' }], 'a queued turn can be taken back');

  socket.deliver(broadcast(2, {
    type: 'turn_end', turn: turn('t-1'), basis: 'cancel:withdrawn', outcome: 'cancelled',
  }));
  ok(!input.disabled, 'withdrawn before it started, and the composer is back');
});

test('Stop asks for every open turn a person started, and not for a background one', () => {
  const { socket, element } = mountBox();

  socket.deliver(broadcast(1, { type: 'turn_start', turn: turn('t-bg', 'unowned') }));
  const stop = element.querySelector('.r2d2-stop');
  ok(stop.disabled, 'an unowned turn cannot be cancelled, so there is nothing to click');
  equal(stop.style.display, 'none', 'and nothing shown either');

  socket.deliver(broadcast(2, { type: 'turn_prompt', turn: turn('t-2'), text: 'and then?' }));
  ok(!stop.disabled, 'a person\'s turn queued behind it can be');
  stop.dispatch('click');
  equal(socket.ofType('cancel'), [{ type: 'cancel', turn: 't-2' }], 'only that one is asked for');
});

test('a refused cancel is a note, and Stop stays available', () => {
  const { socket, element } = mountBox();
  socket.deliver(broadcast(1, { type: 'turn_start', turn: turn('t-1') }));
  const stop = element.querySelector('.r2d2-stop');
  stop.dispatch('click');

  socket.deliver({
    type: 'error', scope: 'connection', topic: 'bug-1992198', session: 's1',
    error: 'the turn was not cancelled: turn t-1 is not open',
  });

  includes(textsOf(element, '.r2d2-note').join(' '), 'not cancelled', 'the refusal is shown');
  ok(!stop.disabled, 'and nothing was latched by the click');
  equal(element.querySelectorAll('.r2d2-message').length, 1, 'the turn on screen is untouched');
});

test('Stop takes Send\'s place while a turn runs, and gives it back', () => {
  const { socket, element } = mountBox();
  const send = element.querySelector('.r2d2-send');
  const stop = element.querySelector('.r2d2-stop');
  equal(stop.style.display, 'none', 'idle: Send has the slot');
  ok(send.style.display !== 'none', 'and it is showing');

  socket.deliver(broadcast(1, { type: 'turn_prompt', turn: turn('t-1'), text: 'go' }));
  equal(send.style.display, 'none', 'a turn takes Send out of the slot');
  equal(stop.style.display, '', 'and gives it to Stop');

  socket.deliver(broadcast(2, { type: 'turn_end', turn: turn('t-1'), basis: 'marker' }));
  equal(stop.style.display, 'none', 'the turn ends and Stop leaves');
  ok(send.style.display !== 'none', 'Send has the slot again');
  ok(!send.disabled, 'and is live');
});

test('a greyed Send holds the slot when there is nothing to stop', () => {
  const { socket, element } = mountBox();
  const send = element.querySelector('.r2d2-send');
  const stop = element.querySelector('.r2d2-stop');

  // An unowned turn is the server's work, not this person's, and cannot be
  // cancelled — so the slot keeps a Send nobody can press rather than a Stop.
  socket.deliver(broadcast(1, { type: 'turn_start', turn: turn('t-bg', 'unowned') }));
  equal(stop.style.display, 'none', 'no Stop, because stopping is not on offer');
  ok(send.style.display !== 'none', 'Send keeps the slot');
  ok(send.disabled, 'greyed, because typing is not on offer either');

  // A person's turn queued behind it can be stopped, so now Stop is worth the slot.
  socket.deliver(broadcast(2, { type: 'turn_prompt', turn: turn('t-2'), text: 'and then?' }));
  equal(stop.style.display, '', 'and it takes it');
  equal(send.style.display, 'none', 'the slot holds one button, not two');
});

test('a background task with no turn keeps a greyed Send in the slot', () => {
  const { socket, element } = mountBox();
  const send = element.querySelector('.r2d2-send');

  socket.deliver(broadcast(1, {
    type: 'task_start', task: { id: 'k-1', kind: 'command' }, command: 'sleep 5',
  }));

  ok(send.disabled, 'the composer is blocked while the task runs');
  ok(send.style.display !== 'none', 'but Send keeps the slot: there is no turn to stop');
  equal(element.querySelector('.r2d2-stop').style.display, 'none', 'so no Stop is offered');
});

// ---- markdown ---------------------------------------------------------------

test('assistant markdown goes through marked and then DOMPurify', () => {
  const rendering = fakeMarkdown();
  const { socket, element } = mountBox(rendering);

  socket.deliver(broadcast(1, {
    type: 'text', turn: turn('t-1'), text: '# hi\n<script>alert(1)</script>',
  }));

  equal(rendering.calls.parsed, ['# hi\n<script>alert(1)</script>'], 'marked saw the source');
  equal(rendering.calls.sanitized.length, 1, 'and DOMPurify saw what marked produced');
  ok(element.querySelector('.r2d2-markdown').innerHTML.indexOf('<script') < 0,
    'what reached the DOM had been sanitized');
});

test('with no marked or DOMPurify the text is shown verbatim, never as HTML', () => {
  // the line most likely to be "simplified" away.
  const { socket, element } = mountBox();

  socket.deliver(broadcast(1, {
    type: 'text', turn: turn('t-1'), text: '**bold** <img src=x onerror=alert(1)>',
  }));

  const content = element.querySelector('.r2d2-markdown');
  equal(content.innerHTML, '', 'nothing was written as markup');
  equal(content.textContent, '**bold** <img src=x onerror=alert(1)>', 'it is plain text');
});

test('successive text messages in one turn are separated rather than run together', () => {
  const rendering = fakeMarkdown();
  const { socket } = mountBox(rendering);

  socket.deliver(broadcast(1, { type: 'text', turn: turn('t-1'), text: 'first' }));
  socket.deliver(broadcast(2, { type: 'text', turn: turn('t-1'), text: 'second' }));

  equal(rendering.calls.parsed[rendering.calls.parsed.length - 1],
    'first\n\n---\n\nsecond', 'the whole turn is re-rendered from its source, with a rule between');
});

// ---- what the host sees -----------------------------------------------------

test('handlers receive the message as delivered, with nothing to unwrap', () => {
  const { socket, box } = mountBox();
  const seen = [];
  box.on('tool_result', (message) => seen.push(message));

  socket.deliver(broadcast(1, {
    type: 'tool_result', turn: turn('t-1'), tool_use_id: 'tu-1',
    tool: 'mcp__notes__worklog_append', content: 'ok', is_error: false,
  }));

  equal(seen.length, 1, 'the handler ran');
  equal(seen[0].tool, 'mcp__notes__worklog_append', 'and read the field straight off it');
});

test('a handler that throws costs its own call and nothing else', () => {
  const { socket, box, element, logged } = mountBox(fakeMarkdown());
  box.on('text', () => { throw new Error('the host broke'); });

  socket.deliver(broadcast(1, { type: 'text', turn: turn('t-1'), text: 'still drawn' }));

  includes(element.querySelector('.r2d2-markdown').innerHTML, 'still drawn',
    'the panel drew the message anyway');
  equal(logged.length, 1, 'and the host was told its handler failed');
});

test('a message type the box has never heard of is passed on, not crashed on', () => {
  const { socket, box, element } = mountBox();
  const seen = [];
  box.on('something_new', (message) => seen.push(message));

  socket.deliver(broadcast(1, { type: 'something_new', turn: turn('t-1'), whatever: 42 }));

  equal(seen.length, 1, 'the host still hears about it');
  ok(element.querySelector('.r2d2-messages'), 'and the panel is intact');
});

// ---- losing things ----------------------------------------------------------

test('a dropped socket reconnects and attaches again', () => {
  const { socket, clock } = mountBox();
  const first = socket;
  first.drop();

  clock.advance(600);
  const second = FakeSocket.latest;
  ok(second !== first, 'a new socket was opened');
  second.open();
  equal(second.lastSent, { type: 'attach', topic: 'bug-1992198', session: 's1' },
    'and it attached again');
});

test('the transcript a reconnect brings back replaces what was on screen', () => {
  const { socket, element, clock } = mountBox(fakeMarkdown());
  socket.deliver(broadcast(1, { type: 'turn_prompt', turn: turn('t-1'), text: 'asked before the drop' }));
  socket.drop();

  clock.advance(600);
  const second = FakeSocket.latest;
  second.open();
  second.deliver({
    type: 'attached', topic: 'bug-1992198', session: 's1', seq: 12,
    turns: [{ id: 't-1', kind: 'user', user: 'asked before the drop', events: [] }],
    turn_active: false, task_ids: [], process_alive: true,
  });

  equal(textsOf(element, '.r2d2-message-user .r2d2-content'), ['asked before the drop'],
    'the question appears once, not twice');
});

test('a blocked composer keeps asking the session what is still running', () => {
  const { socket, clock } = mountBox();
  socket.deliver(broadcast(1, { type: 'turn_start', turn: turn('t-1') }));

  clock.advance(16000);

  equal(socket.ofType('status_query').length, 1, 'it asked once the poll came due');
});

test('an idle composer asks nothing', () => {
  const { socket, clock } = mountBox();

  clock.advance(60000);

  equal(socket.ofType('status_query').length, 0, 'there is nothing to reconcile');
});

test('the session being closed clears the box and starts a new conversation', () => {
  const { socket, element, box } = mountBox(Object.assign(fakeMarkdown(), {
    transcript: [{ id: 't-1', kind: 'user', user: 'a conversation about to end', events: [] }],
  }));

  socket.deliver(broadcast(1, { type: 'session_closed' }));

  equal(element.querySelectorAll('.r2d2-message').length, 0, 'the deleted conversation is gone');
  equal(box.session, null, 'and the box is no longer holding its name');
  equal(socket.lastSent, { type: 'attach', topic: 'bug-1992198' }, 'it asked for a fresh session');
});

test('the process exiting is reported without ending the conversation', () => {
  const { socket, element } = mountBox();

  socket.deliver(broadcast(1, { type: 'process_exited', returncode: 1 }));

  equal(textsOf(element, '.r2d2-note').length, 1, 'the reader is told');
  ok(!element.querySelector('.r2d2-input').disabled, 'and can ask the next question');
});

test('destroy closes the socket, stops the timers, and hands the element back empty', () => {
  const { socket, element, box, clock } = mountBox();
  socket.deliver(broadcast(1, { type: 'turn_start', turn: turn('t-1') }));

  box.destroy();
  clock.advance(60000);

  ok(socket.closed, 'the socket was closed');
  equal(socket.ofType('status_query').length, 0, 'the status poll stopped');
  equal(element.childNodes.length, 0, 'the element is empty');
  ok(!element.classList.contains('r2d2-box'), 'and no longer claims to be a box');
});

test('attach switches conversations without clearing the one still on screen', () => {
  const { socket, element, box } = mountBox(Object.assign(fakeMarkdown(), {
    transcript: [{ id: 't-1', kind: 'user', user: 'the old conversation', events: [] }],
  }));

  box.attach('bug-1992198', 's2');

  equal(socket.lastSent, { type: 'attach', topic: 'bug-1992198', session: 's2' }, 'it asked');
  equal(textsOf(element, '.r2d2-message-user .r2d2-content'), ['the old conversation'],
    'and kept showing the old one until the answer arrives');
});
