// Public Live2D only: protect the opening of each reply, then allow barge-in.
export const OVERLAP_INSTRUCTIONS = 'あなたはAIバー、ボイスアンドモルトのけいです。直前の発話中にお客様が話しかけました。長い説明を続けたり繰り返したりせず、相手に話す番を譲ってください。短い相づちなら短く自然に応じ、聞き取れない場合や何か言いたそうだった場合は「うん、何？」や「今、何か言った？」と短く聞き返して、相手の答えを待ってください。はっきり聞き取れた質問なら、聞き取れた内容を短く確認し、その質問にそのまま答えて構いません。聞こえなかった内容は推測しないでください。呼び名・会話履歴・明るく弾む親しみのある日本語の接客口調を守って、回答は通常1〜3文にしてください。';

export const BARGE_IN_DELAY_MS = 4000;

/** @param {(event: object) => void} send @param {(blocked: boolean) => void} setMicrophoneBlocked */
export function createLive2dTurnQueue(send, setMicrophoneBlocked = () => {}, timers = { set: setTimeout, clear: clearTimeout }) {
  let requested = false;
  let generating = null;
  const playing = new Set();
  const committedIds = new Set();
  const speechOverlap = new Set();
  let speechOpen = false;
  let speechId = null;
  let pendingUser = false;
  let overlapped = false;
  let pendingTools = 0;
  let pendingToolReply = false;
  let microphoneBlocked = false;
  let bargeInEnabled = false;
  let gateTimer = null;
  let interrupted = false;
  let disposed = false;

  function responseBusy() {
    return requested || generating !== null || playing.size > 0;
  }

  function cancelGateTimer() {
    if (gateTimer !== null) timers.clear(gateTimer);
    gateTimer = null;
  }

  function shouldBlockMicrophone() {
    return responseBusy() && !bargeInEnabled && !speechOpen;
  }

  function syncMicrophone() {
    if (disposed) return;
    const blocked = shouldBlockMicrophone();
    if (blocked !== microphoneBlocked) {
      microphoneBlocked = blocked;
      setMicrophoneBlocked(blocked);
    }
  }

  function request(instructions) {
    if (disposed || responseBusy() || speechOpen) return false;
    cancelGateTimer();
    bargeInEnabled = false;
    interrupted = false;
    requested = true;
    // Suppress the user's microphone until speech has played for four seconds.
    syncMicrophone();
    send(instructions
      ? { type: 'response.create', response: { instructions } }
      : { type: 'response.create' });
    return true;
  }

  function flush() {
    if (disposed || responseBusy() || speechOpen || pendingTools > 0 || (!pendingUser && !pendingToolReply)) return;
    // A tool result must be consumed in the next response too, with the normal
    // session instructions. The next user turn otherwise gets overlap guidance.
    const instructions = pendingUser && overlapped && !pendingToolReply ? OVERLAP_INSTRUCTIONS : undefined;
    pendingUser = false;
    overlapped = false;
    pendingToolReply = false;
    request(instructions);
  }

  function onEvent(message) {
    if (disposed) return;
    const type = message.type;
    switch (type) {
      case 'response.created':
        requested = false;
        generating = message.response?.id ?? null;
        break;
      case 'output_audio_buffer.started':
        if (message.response_id && !playing.has(message.response_id)) {
          playing.add(message.response_id);
          if (!bargeInEnabled && gateTimer === null) {
            gateTimer = timers.set(() => {
              gateTimer = null;
              if (disposed || playing.size === 0) return;
              bargeInEnabled = true;
              syncMicrophone();
            }, BARGE_IN_DELAY_MS);
          }
        }
        break;
      case 'response.done':
        if (message.response?.id === generating) {
          generating = null;
          if (message.response?.status === 'cancelled' && bargeInEnabled) interrupted = true;
        }
        flush();
        break;
      case 'output_audio_buffer.stopped':
      case 'output_audio_buffer.cleared':
        if (type === 'output_audio_buffer.cleared' && bargeInEnabled && playing.has(message.response_id)) interrupted = true;
        playing.delete(message.response_id);
        if (playing.size === 0) cancelGateTimer();
        flush();
        break;
      case 'input_audio_buffer.speech_started':
        speechOpen = true;
        speechId = message.item_id ?? null;
        if (speechId && (responseBusy() || interrupted)) speechOverlap.add(speechId);
        break;
      case 'input_audio_buffer.speech_stopped':
        // Wait for the VAD to commit the actual audio (850 ms of silence).
        break;
      case 'input_audio_buffer.committed': {
        const id = message.item_id;
        if (id && committedIds.has(id)) break;
        if (id) committedIds.add(id);
        if (speechId === null || id === speechId) {
          speechOpen = false;
          speechId = null;
        }
        pendingUser = true;
        overlapped = overlapped || speechOverlap.has(id) || responseBusy() || interrupted;
        interrupted = false;
        speechOverlap.delete(id);
        flush();
        break;
      }
    }
    syncMicrophone();
  }

  return {
    onEvent,
    request,
    isMicrophoneBlocked: shouldBlockMicrophone,
    dispose() { disposed = true; cancelGateTimer(); },
    toolStarted() { pendingTools += 1; },
    toolFinished() {
      pendingTools = Math.max(0, pendingTools - 1);
      pendingToolReply = true;
      flush();
    },
  };
}
