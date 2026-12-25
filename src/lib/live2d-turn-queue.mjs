// Public Live2D only: preserve audio playback and queue user/tool turns.
export const OVERLAP_INSTRUCTIONS = 'あなたはAIバー、ボイスアンドモルトのけいです。直前にあなたが話している間にお客様の声が重なりました。前の話を繰り返さず、明らかな短い相づちなら軽く受け止めて自然に会話してください。何か言いたそうだった場合は「ん？今、何か言った？」など短く自然に聞き返し、相手の答えを待ってください。はっきり聞き取れた質問なら、聞き取れた内容を短く確認し、その質問にそのまま答えて構いません。聞こえなかった内容は推測しないでください。呼び名・会話履歴・バーの落ち着いた日本語の口調を守って、回答は通常1〜3文にしてください。';

/** @param {(event: object) => void} send @param {(blocked: boolean) => void} setMicrophoneBlocked */
export function createLive2dTurnQueue(send, setMicrophoneBlocked = () => {}) {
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

  function responseBusy() {
    return requested || generating !== null || playing.size > 0;
  }

  function syncMicrophone() {
    const blocked = responseBusy();
    if (blocked !== microphoneBlocked) {
      microphoneBlocked = blocked;
      setMicrophoneBlocked(blocked);
    }
  }

  function request(instructions) {
    if (responseBusy()) return false;
    requested = true;
    // Close the actual mic track before requesting any assistant speech.
    syncMicrophone();
    send(instructions
      ? { type: 'response.create', response: { instructions } }
      : { type: 'response.create' });
    return true;
  }

  function flush() {
    if (responseBusy() || speechOpen || pendingTools > 0 || (!pendingUser && !pendingToolReply)) return;
    // A tool result must be consumed in the next response too, with the normal
    // session instructions. The next user turn otherwise gets overlap guidance.
    const instructions = pendingUser && overlapped && !pendingToolReply ? OVERLAP_INSTRUCTIONS : undefined;
    pendingUser = false;
    overlapped = false;
    pendingToolReply = false;
    request(instructions);
  }

  function onEvent(message) {
    const type = message.type;
    switch (type) {
      case 'response.created':
        requested = false;
        generating = message.response?.id ?? null;
        break;
      case 'output_audio_buffer.started':
        if (message.response_id) playing.add(message.response_id);
        break;
      case 'response.done':
        if (message.response?.id === generating) generating = null;
        flush();
        break;
      case 'output_audio_buffer.stopped':
      case 'output_audio_buffer.cleared':
        playing.delete(message.response_id);
        flush();
        break;
      case 'input_audio_buffer.speech_started':
        speechOpen = true;
        speechId = message.item_id ?? null;
        if (speechId && responseBusy()) speechOverlap.add(speechId);
        break;
      case 'input_audio_buffer.speech_stopped':
        // Keep the gate closed until the VAD has committed the actual audio.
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
        overlapped = overlapped || speechOverlap.has(id) || responseBusy();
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
    isMicrophoneBlocked: responseBusy,
    toolStarted() { pendingTools += 1; },
    toolFinished() {
      pendingTools = Math.max(0, pendingTools - 1);
      pendingToolReply = true;
      flush();
    },
  };
}
