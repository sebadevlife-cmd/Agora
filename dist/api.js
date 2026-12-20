(function (root) {
  "use strict";

  const BASE = "/api/v1";

  class ApiError extends Error {
    constructor(status, code, message, details) {
      super(message);
      this.name = "ApiError";
      this.status = status;
      this.code = code;
      this.details = details;
    }
    /** La ruta no existe en este servidor (p. ej. el runtime todavía no la expone). */
    get unavailable() { return this.status === 404 && this.code === "route_not_found"; }
  }

  async function request(method, path, body, options = {}) {
    const headers = { accept: "application/json", ...(options.headers || {}) };
    const timeoutMs = Number(options.timeoutMs) || 0;
    const init = { method, headers, credentials: "same-origin" };
    if (timeoutMs > 0 && root.AbortSignal?.timeout) init.signal = root.AbortSignal.timeout(timeoutMs);
    if (options.signal) init.signal = options.signal;
    if (body instanceof FormData) init.body = body;
    else if (body !== undefined || method === "POST" || method === "PUT") {
      headers["content-type"] = "application/json";
      init.body = JSON.stringify(body ?? {});
    }
    let res;
    try {
      res = await fetch(path.startsWith("/") ? path : BASE + "/" + path, init);
    } catch (error) {
      const timedOut = error?.name === "TimeoutError" || error?.name === "AbortError";
      throw new ApiError(0, timedOut ? "timeout" : "network_error", timedOut ? "La sala tardó demasiado en abrir." : "No pudimos conectar con el servidor de Ágora.");
    }
    if (res.status === 204) return null;
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = null; }
    if (!res.ok) {
      const error = data && data.error;
      throw new ApiError(res.status, error?.code || "http_" + res.status, error?.message || "Algo salió mal. Probá de nuevo en un momento.", error?.details);
    }
    return data;
  }
  const api = {
    get: (path, options) => request("GET", BASE + path, undefined, options),
    post: (path, body, options) => request("POST", BASE + path, body, options),
    put: (path, body) => request("PUT", BASE + path, body),
    del: (path) => request("DELETE", BASE + path)
  };

  /** Lista de una respuesta que puede venir como arreglo o envuelta en { key: [...] }. */
  function list(data, key) {
    if (Array.isArray(data)) return data;
    if (data && Array.isArray(data[key])) return data[key];
    return [];
  }

  /**
   * offline: abierto con file:// o con servir.mjs (no hay API).
   * login:   la API responde pero no hay sesión.
   * live:    sesión válida.
   */
  async function detect() {
    if (root.location.protocol === "file:") return { mode: "offline" };
    try {
      const res = await fetch(BASE + "/auth/me", { credentials: "same-origin", headers: { accept: "application/json" } });
      const type = res.headers.get("content-type") || "";
      if (!type.includes("application/json")) return { mode: "offline" };
      if (res.status === 401) return { mode: "login" };
      if (res.ok) return { mode: "live", me: await res.json() };
    } catch {}
    return { mode: "offline" };
  }

  async function login(email, password) {
    return password
      ? api.post("/auth/login", { email, password })
      : api.post("/auth/dev-login", { email });
  }

  const clock = (date) => String(date.getHours()).padStart(2, "0") + ":" + String(date.getMinutes()).padStart(2, "0");
  const uid = () => root.crypto?.randomUUID ? root.crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2);

  const LIVE_EVENTS = [
    "snapshot", "room.created", "room.archived", "room.deleted", "room.member_added", "room.member_removed", "message.created",
    "artifact.created", "artifact.revision_created", "artifact.archived", "soul.updated", "drive.file_added", "drive.file_removed",
    "meet.participant_joined", "meet.participant_left", "meet.started", "meet.finished", "meet.settings_updated",
    "meet.recording_changed", "meet.transcript_segment", "meet.agent_invited", "meet.agent_joined", "meet.agent_left",
    "meet.summary_ready", "meet.guest_link_created",
    "schedule.created", "schedule.updated", "schedule.deleted", "schedule.triggered",
    "agent.job_started", "agent.job_progress", "agent.job_finished", "agent.job_failed",
    "workflow.run_started", "workflow.step_updated", "workflow.run_finished", "tool.approval_requested",
    "tool.approval_decided", "alert.raised", "alert.resolved",
    "room.pulse",
    "desk.updated",
    "aws.run_updated", "aws.grant_updated"
  ];

  /**
   * Modelo en vivo con la misma forma que AgoraModel (state.rooms, people, post, edit...)
   * para que app.js y dialogs.js funcionen igual contra la API.
   */
  function createLiveModel(session, hooks = {}) {
    const palette = root.AgoraModel.palette;
    const me = session.user;
    const directory = {};
    const fallbackPerson = (id) => Object.freeze({ id, key: "", name: "Participante", role: "", type: "human", initials: "?", color: "#e0e5ff" });
    const people = new Proxy(directory, {
      get(target, key) {
        if (typeof key !== "string") return target[key];
        return Object.hasOwn(target, key) ? target[key] : key.length >= 32 ? fallbackPerson(key) : undefined;
      }
    });
    const state = { schemaVersion: 1, revision: 0, rooms: [] };
    const streams = new Map();
    const opening = new Map();
    let space = null;
    let connection = "connecting";
    let visibleId = null;

    function addPerson(p) {
      if (!p || !p.id) return;
      const key = p.type === "agent" ? (p.slug || "") : String(p.email || "").split("@")[0];
      directory[p.id] = Object.freeze({ id: p.id, key, name: p.name, role: p.role || "", type: p.type, initials: p.initials || p.name.charAt(0), color: p.color || "#e0e5ff" });
    }

    function blankRoom(dto) {
      return {
        id: dto.id, slug: dto.slug, name: dto.name, kind: dto.kind, icon: dto.icon || "folder", description: dto.description || "",
        myRole: dto.myRole, useCount: Number(dto.useCount) || 0, archivedAt: dto.archivedAt, members: [], messages: [], versions: [], artifact: null, artifactMeta: null,
        drive: { files: [] }, soul: null, meet: { participants: [] }, loaded: false, cursor: null, extra: {}
      };
    }

    function toMessage(dto) {
      const created = new Date(dto.createdAt);
      const message = { id: dto.id, author: dto.author.id, authorType: dto.author.type, text: dto.text, time: clock(created), createdAt: dto.createdAt };
      if (dto.direction) message.direction = dto.direction;
      if (dto.replyTo) message.replyTo = dto.replyTo;
      if (dto.artifactRevisionId) message.versionId = dto.artifactRevisionId;
      const file = (dto.attachments || [])[0];
      if (file) message.attachment = { name: file.name, type: file.mimeType || "application/octet-stream", size: Number(file.size) || 0, fileId: file.fileId || null, url: file.url || null };
      return message;
    }

    function artifactView(meta, content) {
      return { ...(content || {}), type: meta.type, name: (content && content.name) || meta.title, points: Array.isArray(content?.points) ? content.points : [] };
    }

    function toVersion(meta, revision) {
      return { id: revision.id, label: revision.label, time: clock(new Date(revision.createdAt)), createdAt: revision.createdAt, author: revision.author.id, note: revision.note, artifact: artifactView(meta, revision.content) };
    }

    function rememberPiece(meta, revision) {
      return {
        id: meta.id, type: meta.type, title: meta.title,
        label: revision?.label || "", note: revision?.note || "",
        artifact: artifactView(meta, revision?.content)
      };
    }
    function upsertPiece(room, meta, revision) {
      const piece = rememberPiece(meta, revision);
      room.pieces = room.pieces || [];
      const index = room.pieces.findIndex((item) => item.id === piece.id);
      if (index >= 0) room.pieces[index] = piece;
      else room.pieces.push(piece);
    }
    function setArtifact(room, meta, revisions) {
      room.artifactMeta = meta;
      const current = meta.currentRevision || revisions[0];
      room.artifact = current ? artifactView(meta, current.content) : null;
      room.versions = revisions.map((r) => toVersion(meta, r));
      if (current && !room.versions.some((v) => v.id === current.id)) room.versions.unshift(toVersion(meta, current));
    }

    async function applySnapshot(room, snapshot) {
      for (const member of snapshot.members || []) addPerson(member.principal);
      const dto = snapshot.room || {};
      Object.assign(room, { name: dto.name ?? room.name, description: dto.description ?? room.description, icon: dto.icon || room.icon, myRole: dto.myRole ?? room.myRole, archivedAt: dto.archivedAt ?? null });
      room.members = (snapshot.members || []).map((m) => m.principal.id);
      room.roles = Object.fromEntries((snapshot.members || []).map((m) => [m.principal.id, m.role]));
      room.messages = (snapshot.messages || []).map(toMessage);
      room.drive = snapshot.drive || { files: [] };
      room.soul = snapshot.soul || null;
      room.meet = snapshot.meet || { participants: [] };
      const known = new Set(["cursor", "room", "members", "messages", "messagesCursor", "artifacts", "soul", "drive", "meet", "reason"]);
      room.extra = Object.fromEntries(Object.entries(snapshot).filter(([key]) => !known.has(key)));
      room.pieces = (snapshot.artifacts || []).map((meta) => rememberPiece(meta, meta.currentRevision));
      const artifacts = snapshot.artifacts || [];
      const main = artifacts.find((a) => a.id === room.artifactMeta?.id) || artifacts[0];
      if (main) {
        const current = main.currentRevision ? [main.currentRevision] : [];
        if (current.length) setArtifact(room, main, current);
        const artifactId = main.id;
        void api.get(`/rooms/${room.id}/artifacts/${artifactId}/revisions?limit=50`, { timeoutMs: 12000 }).then((page) => {
          if (room.artifactMeta?.id !== artifactId) return;
          setArtifact(room, main, page.revisions || current);
          changed(room.id, { type: "revisions" });
        }).catch(() => {});
      } else {
        room.artifact = null; room.artifactMeta = null; room.versions = [];
      }
      room.cursor = snapshot.cursor;
      room.loaded = true;
      room.openError = "";
    }

    function changed(roomId, event) {
      state.revision += 1;
      hooks.onChange?.(roomId, event);
    }

    function applyEvent(room, type, event) {
      const payload = event.payload || {};
      switch (type) {
        case "message.created": {
          if (payload.desk) {
            room.extra = room.extra || {};
            room.extra.desk = payload.desk;
          }
          const message = toMessage(payload.message);
          if (room.messages.some((m) => m.id === message.id)) return;
          const pending = room.messages.findIndex((m) => m.pending && m.author === message.author && m.text === message.text);
          if (pending >= 0) room.messages.splice(pending, 1, message);
          else room.messages.push(message);
          break;
        }
        case "artifact.created":
          upsertPiece(room, payload.artifact, payload.artifact.currentRevision);
          if (!room.artifactMeta) setArtifact(room, payload.artifact, []);
          break;
        case "artifact.archived": {
          room.pieces = (room.pieces || []).filter(piece => piece.id !== payload.artifactId);
          if (room.artifactMeta?.id !== payload.artifactId) break;
          room.artifact = null;
          room.artifactMeta = null;
          room.versions = [];
          void api.get(`/rooms/${room.id}/artifacts`).then(({ artifacts }) => {
            if (!room.artifactMeta && artifacts?.[0]) {
              setArtifact(room, artifacts[0], []);
              changed(room.id, { type: "artifact.archived" });
            }
          }).catch(() => {});
          break;
        }
        case "artifact.revision_created": {
          const meta = { ...payload.artifact, currentRevision: payload.revision };
          upsertPiece(room, meta, payload.revision);
          if (room.artifactMeta && payload.artifact.id !== room.artifactMeta.id) break;
          room.artifactMeta = meta;
          room.artifact = artifactView(meta, payload.revision.content);
          if (!room.versions.some((v) => v.id === payload.revision.id)) room.versions.unshift(toVersion(meta, payload.revision));
          break;
        }
        case "room.member_added":
          addPerson(payload.member.principal);
          if (!room.members.includes(payload.member.principal.id)) room.members.push(payload.member.principal.id);
          break;
        case "room.member_removed":
          room.members = room.members.filter((id) => id !== payload.principal.id);
          if (payload.principal.id === me.id) {
            disconnect(room.id);
            state.rooms = state.rooms.filter((r) => r.id !== room.id);
          }
          break;
        case "room.archived":
          room.archivedAt = payload.room?.archivedAt || new Date().toISOString();
          break;
        case "room.deleted":
          disconnect(room.id);
          state.rooms = state.rooms.filter((item) => item.id !== room.id);
          break;
        case "soul.updated":
          room.soul = payload.soul;
          break;
        case "drive.file_added":
          if (!room.drive.files.some((f) => f.id === payload.file.id)) room.drive.files.unshift(payload.file);
          break;
        case "drive.file_removed":
          room.drive.files = room.drive.files.filter((f) => f.id !== payload.fileId);
          break;
        case "meet.participant_joined": {
          const person = payload.participant?.person;
          if (person) addPerson(person);
          const p = payload.participant || {};
          const same = (x) => (p.identity && x.identity === p.identity) || (p.principal?.id && x.person?.id === p.principal.id);
          const list = room.meet.participants.filter((x) => !same(x));
          room.meet.participants = [...list, { person, identity: p.identity, kind: p.kind, name: person?.name || p.name || "Participante", joinedAt: event.createdAt }];
          break;
        }
        case "meet.participant_left":
          room.meet.participants = room.meet.participants.filter((x) => !((payload.identity && x.identity === payload.identity) || (payload.principal?.id && x.person?.id === payload.principal.id)));
          break;
        case "meet.finished":
          room.meet.participants = [];
          room.meet.session = null;
          break;
        case "room.pulse":
          room.extra = room.extra || {};
          room.extra.pulse = { state: payload.state || "idle", at: payload.at || null, agentAt: payload.agentAt || null };
          break;
        case "desk.updated":
          room.extra = room.extra || {};
          if (payload.desk) room.extra.desk = payload.desk;
          break;
      }
    }

    function connect(room) {
      if (streams.has(room.id) || !root.EventSource) return;
      const url = `${BASE}/rooms/${room.id}/events` + (room.cursor ? `?lastEventId=${encodeURIComponent(room.cursor)}` : "");
      const source = new EventSource(url, { withCredentials: true });
      streams.set(room.id, source);
      const status = (value) => { if (connection !== value) { connection = value; hooks.onConnection?.(value); } };
      source.onopen = () => status("live");
      source.onerror = () => status(source.readyState === EventSource.CLOSED ? "closed" : "reconnecting");
      for (const type of LIVE_EVENTS) {
        source.addEventListener(type, async (message) => {
          let data;
          try { data = JSON.parse(message.data); } catch { return; }
          if (message.lastEventId) room.cursor = message.lastEventId;
          if (type === "snapshot") {
            await applySnapshot(room, data);
          } else {
            applyEvent(room, type, data);
          }
          changed(room.id, { type, data });
        });
      }
    }

    function disconnect(roomId) {
      streams.get(roomId)?.close();
      streams.delete(roomId);
    }

    function getRoom(_state, roomId) {
      return state.rooms.find((room) => room.id === roomId);
    }

    async function init() {
      const [spaceRes, dirRes, roomsRes] = await Promise.all([api.get("/spaces/current"), api.get("/spaces/current/directory"), api.get("/rooms")]);
      space = spaceRes.space || spaceRes;
      for (const person of dirRes.people || []) addPerson(person);
      addPerson({ ...me, type: "human", role: me.title });
      state.rooms = (roomsRes.rooms || []).map(blankRoom);
      return state;
    }

    async function fetchSnapshot(roomId) {
      const path = `/rooms/${roomId}/snapshot`;
      try {
        return await api.get(path, { timeoutMs: 12000 });
      } catch (error) {
        if (error.code !== "network_error" && error.code !== "timeout") throw error;
        return await api.get(path, { timeoutMs: 12000 });
      }
    }

    function ensureLoaded(room) {
      const pending = opening.get(room.id);
      if (pending) return pending;
      const next = (async () => {
        const { snapshot } = await fetchSnapshot(room.id);
        await applySnapshot(room, snapshot);
      })();
      opening.set(room.id, next);
      next.finally(() => { if (opening.get(room.id) === next) opening.delete(room.id); });
      return next;
    }

    /** Carga la instantánea de la sala y deja un solo stream SSE abierto (el de la sala visible). */
    async function openRoom(roomId) {
      const room = getRoom(state, roomId);
      if (!room) return null;
      visibleId = roomId;
      for (const id of [...streams.keys()]) if (id !== roomId) disconnect(id);
      if (!room.loaded) await ensureLoaded(room);
      if (visibleId !== roomId) return room;
      connect(room);
      return room;
    }

    function post(_state, roomId, text, attachment) {
      const room = getRoom(state, roomId);
      const clean = String(text ?? "").trim().slice(0, 12000);
      if (!room || (!clean && !attachment)) return null;
      const now = new Date();
      const message = { id: "tmp-" + uid(), author: me.id, text: clean, time: clock(now), createdAt: now.toISOString(), pending: true };
      if (attachment) message.attachment = attachment;
      room.messages.push(message);
      const body = { text: clean, idempotencyKey: uid() };
      if (attachment?.fileId) body.attachments = [{ name: attachment.name, fileId: attachment.fileId }];
      api.post(`/rooms/${roomId}/messages`, body).then(({ message: dto }) => {
        const index = room.messages.indexOf(message);
        const already = room.messages.some((m) => m.id === dto.id);
        if (index >= 0) room.messages.splice(index, 1, ...(already ? [] : [toMessage(dto)]));
        changed(roomId, { type: "message.sent" });
      }).catch((error) => {
        message.pending = false;
        message.failed = true;
        hooks.onError?.(error.message || "No se pudo enviar el mensaje.");
        changed(roomId, { type: "message.failed" });
      });
      return message;
    }

    async function createRoom(_state, options = {}) {
      const name = String(options.name || "").trim().slice(0, 80);
      if (!name) return null;
      const members = (options.members || []).filter((id) => id !== me.id && directory[id]).map((id) => ({ type: directory[id].type, id }));
      const { room: dto } = await api.post("/rooms", { name, description: String(options.description || "").trim().slice(0, 500), kind: options.kind === "department" ? "department" : "project", members });
      const room = blankRoom(dto);
      state.rooms.push(room);
      return room;
    }

    async function invite(_state, roomId, ids) {
      const members = (Array.isArray(ids) ? ids : [ids]).filter((id) => directory[id]).map((id) => ({ type: directory[id].type, id }));
      if (!members.length) return [];
      const { added } = await api.post(`/rooms/${roomId}/members`, { members });
      const room = getRoom(state, roomId);
      for (const member of added) if (room && !room.members.includes(member.principal.id)) room.members.push(member.principal.id);
      return added.map((m) => m.principal.id);
    }

    function conflictError(error) {
      return error.code === "revision_conflict" ? new Error("La pieza cambió mientras la editabas. Ya cargamos la última versión: revisala y volvé a guardar.") : error;
    }

    async function edit(_state, roomId, patch, note) {
      const room = getRoom(state, roomId);
      if (!room?.artifactMeta) throw new Error("La sala todavía no tiene una pieza para editar.");
      const next = { ...room.artifact };
      delete next.type;
      for (const [key, value] of Object.entries(patch || {})) {
        if (key === "type") continue;
        if (typeof value === "string") next[key] = value;
        else if (Array.isArray(value) && value.every((item) => typeof item === "string")) next[key] = value;
      }
      const before = { ...room.artifact }; delete before.type;
      if (JSON.stringify(next) === JSON.stringify(before)) return null;
      try {
        const { revision, artifact } = await api.post(`/rooms/${roomId}/artifacts/${room.artifactMeta.id}/revisions`, {
          baseRevisionId: room.artifactMeta.currentRevisionId, content: next, note: note || "Edición de la pieza", title: patch.name || undefined
        });
        applyEvent(room, "artifact.revision_created", { payload: { artifact, revision } });
        return room.versions.find((v) => v.id === revision.id);
      } catch (error) {
        if (error.code === "revision_conflict") { room.loaded = false; await openRoom(roomId); changed(roomId, { type: "conflict" }); }
        throw conflictError(error);
      }
    }

    async function restore(_state, roomId, versionId) {
      const room = getRoom(state, roomId);
      if (!room?.artifactMeta) return null;
      try {
        const { revision, artifact } = await api.post(`/rooms/${roomId}/artifacts/${room.artifactMeta.id}/revisions/${versionId}/restore`, { baseRevisionId: room.artifactMeta.currentRevisionId });
        applyEvent(room, "artifact.revision_created", { payload: { artifact, revision } });
        return room.versions.find((v) => v.id === revision.id);
      } catch (error) {
        if (error.code === "revision_conflict") { room.loaded = false; await openRoom(roomId); changed(roomId, { type: "conflict" }); }
        throw conflictError(error);
      }
    }

    async function uploadFile(roomId, file, folder) {
      const form = new FormData();
      form.append("file", file, file.name);
      const query = folder ? `?folder=${encodeURIComponent(folder)}` : "";
      const { file: dto } = await request("POST", `${BASE}/rooms/${roomId}/drive/files${query}`, form);
      const room = getRoom(state, roomId);
      if (room && !room.drive.files.some((f) => f.id === dto.id)) room.drive.files.unshift(dto);
      return dto;
    }

    async function fileUrl(roomId, fileId, disposition = "inline") {
      return (await api.get(`/rooms/${roomId}/drive/files/${fileId}/url?disposition=${disposition}`)).url;
    }

    async function logout() {
      for (const id of [...streams.keys()]) disconnect(id);
      await api.post("/auth/logout", {});
    }

    return {
      live: true, storageKey: null, currentUser: me.id, me, palette, people, state,
      get space() { return space; },
      get connection() { return connection; },
      get lastSaveSucceeded() { return true; },
      load: () => state, init, openRoom, getRoom, post, createRoom, invite, edit, restore, uploadFile, fileUrl, logout,
      respond: () => null, save: () => true
    };
  }

  root.AgoraApi = Object.freeze({ ApiError, request, api, list, detect, login, createLiveModel });
})(window);
