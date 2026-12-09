(function () {
  'use strict';

  // Llamada de LiveKit dentro de Ágora (cliente UMD en vendor/, sin build). La llamada
  // sobrevive a los redibujos del panel: los videos viven en un nodo propio que se vuelve
  // a montar donde haga falta, y el audio sigue aunque el panel se cierre.
  const PTT_TOPIC = 'agora.ptt';
  const listeners = new Set();
  let room = null;
  let roomId = null;
  let stage = null;
  let audioSink = null;

  const lk = () => window.LivekitClient;
  const available = () => Boolean(lk()?.Room);

  function ensureNodes() {
    if (!stage) {
      stage = document.createElement('div');
      stage.className = 'mc-stage';
      stage.setAttribute('aria-label', 'Video de la reunión');
    }
    if (!audioSink) {
      audioSink = document.createElement('div');
      audioSink.hidden = true;
      document.body.appendChild(audioSink);
    }
  }

  const kindOf = (identity) => identity.startsWith('agent:') ? 'agent' : identity.startsWith('guest:') ? 'guest' : 'human';

  function state() {
    if (!room) return { connected: false, roomId: null, mic: false, cam: false, participants: [] };
    const local = room.localParticipant;
    const people = [local, ...room.remoteParticipants.values()].map((p) => ({
      identity: p.identity,
      name: p.name || p.identity,
      kind: kindOf(p.identity),
      speaking: Boolean(p.isSpeaking),
      local: p === local,
      micOn: p.isMicrophoneEnabled !== false
    }));
    return {
      connected: room.state === 'connected',
      roomId,
      mic: local.isMicrophoneEnabled,
      cam: local.isCameraEnabled,
      canPublish: local.permissions?.canPublish !== false,
      participants: people
    };
  }

  function emit() {
    const snapshot = state();
    for (const listener of listeners) {
      try { listener(snapshot); } catch { /* un oyente roto no corta la llamada */ }
    }
  }

  function tile(participant) {
    let element = stage.querySelector(`[data-identity="${CSS.escape(participant.identity)}"]`);
    if (!element) {
      element = document.createElement('figure');
      element.className = 'mc-tile';
      element.dataset.identity = participant.identity;
      element.dataset.kind = kindOf(participant.identity);
      element.innerHTML = '<div class="mc-video"></div><figcaption></figcaption>';
      stage.appendChild(element);
    }
    element.querySelector('figcaption').textContent = (participant.name || participant.identity) + (kindOf(participant.identity) === 'agent' ? ' · agente' : '');
    return element;
  }

  function attach(track, participant) {
    ensureNodes();
    if (track.kind === 'audio') {
      if (participant !== room?.localParticipant) audioSink.appendChild(track.attach());
      return;
    }
    const element = track.attach();
    element.muted = true;
    const box = tile(participant).querySelector('.mc-video');
    box.replaceChildren(element);
  }

  function detach(track, participant) {
    for (const element of track.detach()) element.remove();
    if (track.kind === 'video' && participant) {
      const box = stage?.querySelector(`[data-identity="${CSS.escape(participant.identity)}"] .mc-video`);
      box?.replaceChildren();
    }
  }

  async function join({ serverUrl, token, roomId: id, audio = true, video = false }) {
    if (!available()) throw new Error('No se pudo cargar el cliente de LiveKit.');
    if (room && roomId === id && room.state === 'connected') return state();
    await leave();
    ensureNodes();
    const { Room, RoomEvent } = lk();
    room = new Room({ adaptiveStream: true, dynacast: true });
    roomId = id;
    room
      .on(RoomEvent.TrackSubscribed, (track, _pub, participant) => { attach(track, participant); emit(); })
      .on(RoomEvent.TrackUnsubscribed, (track, _pub, participant) => { detach(track, participant); emit(); })
      .on(RoomEvent.LocalTrackPublished, (pub) => { if (pub.track) attach(pub.track, room.localParticipant); emit(); })
      .on(RoomEvent.LocalTrackUnpublished, (pub) => { if (pub.track) detach(pub.track, room.localParticipant); emit(); })
      .on(RoomEvent.ParticipantConnected, (participant) => { tile(participant); emit(); })
      .on(RoomEvent.ParticipantDisconnected, (participant) => {
        stage?.querySelector(`[data-identity="${CSS.escape(participant.identity)}"]`)?.remove();
        emit();
      })
      .on(RoomEvent.ActiveSpeakersChanged, (speakers) => {
        const ids = new Set(speakers.map((p) => p.identity));
        stage?.querySelectorAll('.mc-tile').forEach((element) => element.classList.toggle('is-speaking', ids.has(element.dataset.identity)));
        emit();
      })
      .on(RoomEvent.TrackMuted, emit)
      .on(RoomEvent.TrackUnmuted, emit)
      .on(RoomEvent.Disconnected, () => { cleanup(); emit(); });
    await room.connect(serverUrl, token);
    tile(room.localParticipant);
    for (const participant of room.remoteParticipants.values()) tile(participant);
    await room.startAudio().catch(() => undefined);
    const canPublish = room.localParticipant.permissions?.canPublish !== false;
    if (canPublish && audio) await room.localParticipant.setMicrophoneEnabled(true).catch(() => undefined);
    if (canPublish && video) await room.localParticipant.setCameraEnabled(true).catch(() => undefined);
    emit();
    return state();
  }

  function cleanup() {
    stage?.replaceChildren();
    audioSink?.replaceChildren();
    room = null;
    roomId = null;
  }

  async function leave() {
    if (!room) return;
    const current = room;
    cleanup();
    await current.disconnect().catch(() => undefined);
    emit();
  }

  async function toggleMic() {
    if (!room) return;
    await room.localParticipant.setMicrophoneEnabled(!room.localParticipant.isMicrophoneEnabled);
    emit();
  }

  async function toggleCam() {
    if (!room) return;
    await room.localParticipant.setCameraEnabled(!room.localParticipant.isCameraEnabled);
    emit();
  }

  /** Push-to-talk hacia un agente: mientras está activo, lo próximo que digas va para él. */
  async function pushToTalk(agentId, active) {
    if (!room) return;
    const payload = new TextEncoder().encode(JSON.stringify({ agentId, active }));
    await room.localParticipant.publishData(payload, { reliable: true, topic: PTT_TOPIC });
  }

  /** Monta el escenario de video dentro del panel (si la llamada es de esta sala). */
  function mount(container, id) {
    ensureNodes();
    if (!container || !room || roomId !== id) return false;
    container.appendChild(stage);
    return true;
  }

  window.AgoraCall = {
    available,
    join,
    leave,
    toggleMic,
    toggleCam,
    pushToTalk,
    mount,
    state,
    onChange(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    get roomId() { return roomId; }
  };
})();
