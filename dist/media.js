(() => {
  'use strict';

  const limit = 25 * 1024 * 1024;
  const textLimit = 20000;
  const database = 'agora-media-v1';
  const store = 'attachments';
  const keyPattern = /^m-[a-f0-9-]{32,36}$/i;
  const extensions = {
    png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif',
    mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', m4a: 'audio/mp4', aac: 'audio/aac', flac: 'audio/flac',
    mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', ogv: 'video/ogg', pdf: 'application/pdf',
    txt: 'text/plain', md: 'text/markdown', csv: 'text/csv', json: 'application/json', log: 'text/plain'
  };
  const raster = /^image\/(png|jpeg|gif|webp|avif)$/;
  let currentDialog = null;

  function mimeOf(file) {
    const type = String(file.type || '').toLowerCase().split(';')[0].trim();
    if (type && type !== 'application/octet-stream') return type;
    const ext = (file.name || '').split('.').pop().toLowerCase();
    return Object.hasOwn(extensions, ext) ? extensions[ext] : 'application/octet-stream';
  }
  function isText(type) {
    return type.startsWith('text/') || ['application/json', 'application/xml', 'application/yaml'].includes(type);
  }
  function blobId() {
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    return 'm-' + [...bytes].map(value => value.toString(16).padStart(2, '0')).join('');
  }
  function connect() {
    return new Promise((resolve, reject) => {
      const request = window.indexedDB.open(database, 1);
      let blocked = false;
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains(store)) request.result.createObjectStore(store);
      };
      request.onblocked = () => {
        blocked = true;
        reject(new Error('El almacén está ocupado. Cerrá otras pestañas de Ágora y volvé a intentar.'));
      };
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        if (blocked) request.result.close();
        else resolve(request.result);
      };
    });
  }
  async function access(id, blob) {
    const db = await connect();
    try {
      return await new Promise((resolve, reject) => {
        const transaction = db.transaction(store, blob ? 'readwrite' : 'readonly');
        const collection = transaction.objectStore(store);
        const request = blob ? collection.add(blob, id) : collection.get(id);
        transaction.oncomplete = () => resolve(request.result);
        transaction.onabort = () => reject(transaction.error || new Error('Transacción interrumpida.'));
        transaction.onerror = () => reject(transaction.error || request.error);
      });
    } finally {
      db.close();
    }
  }
  function readDataUrl(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(blob);
    });
  }
  async function thumbnail(blob) {
    if (!raster.test(blob.type)) return null;
    // Keep chat metadata small; the full image stays in IndexedDB.
    if (blob.size <= 36 * 1024 && blob.type !== 'image/avif') return readDataUrl(blob);
    if (!window.createImageBitmap || blob.size > 4 * 1024 * 1024) return null;
    const picture = await createImageBitmap(blob, { resizeWidth: 160 });
    try {
      const scale = Math.min(1, 160 / Math.max(picture.width, picture.height));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(picture.width * scale));
      canvas.height = Math.max(1, Math.round(picture.height * scale));
      const context = canvas.getContext('2d');
      if (!context) return null;
      context.drawImage(picture, 0, 0, canvas.width, canvas.height);
      return canvas.toDataURL('image/webp', 0.76);
    } finally {
      picture.close();
    }
  }
  async function prepare(file) {
    if (!(file instanceof Blob) || !String(file.name || '').trim()) throw new Error('Elegí un archivo para adjuntar.');
    if (file.size > limit) throw new Error('El archivo supera el límite de 25 MB de la demo.');
    const type = mimeOf(file);
    const blob = file.slice(0, file.size, type);
    const attachment = { name: file.name, type, size: blob.size, blobId: blobId() };
    if (isText(type)) attachment.text = (await blob.slice(0, textLimit * 4).text()).slice(0, textLimit);
    const thumb = await thumbnail(blob).catch(() => null);
    if (thumb && thumb.length < 62000) attachment.dataUrl = thumb;
    try {
      await access(attachment.blobId, blob);
    } catch (error) {
      if (error.name === 'QuotaExceededError') throw new Error('El navegador se quedó sin espacio para guardar el archivo.');
      throw new Error('No se pudo guardar el archivo en este navegador. Volvé a intentar con almacenamiento local disponible.');
    }
    return attachment;
  }
  async function original(attachment) {
    if (typeof attachment.remote === 'function') {
      // Archivo del Drive de la sala: se pide una URL firmada de vida corta y se descarga.
      const response = await fetch(await attachment.remote(), { credentials: 'same-origin' });
      if (response.status === 410) throw new Error('El enlace venció. Volvé a abrir el archivo.');
      if (!response.ok) throw new Error('No pudimos descargar el archivo del Drive de la sala.');
      return response.blob();
    }
    if (attachment.blobId) {
      if (!keyPattern.test(attachment.blobId)) throw new Error('El identificador de este archivo no es válido.');
      const blob = await access(attachment.blobId);
      if (blob instanceof Blob) return blob;
      throw new Error('El archivo ya no está en el almacenamiento de este navegador.');
    }
    // Older messages stored small images or plain text directly in their metadata.
    const match = /^data:(image\/(?:jpeg|png|webp|gif));base64,([a-z0-9+/=\s]+)$/i.exec(attachment.dataUrl || '');
    if (match) {
      const bytes = Uint8Array.from(atob(match[2]), char => char.charCodeAt(0));
      return new Blob([bytes], { type: match[1] });
    }
    if (typeof attachment.text === 'string') return new Blob([attachment.text], { type: 'text/plain' });
    throw new Error('Esta referencia no incluye el archivo. Volvé a adjuntarlo para abrirlo.');
  }
  function node(tag, className, text) {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (text !== undefined) element.textContent = text;
    return element;
  }
  function formatSize(size) {
    if (size < 1024) return size + ' B';
    const mb = size >= 1024 * 1024;
    const number = size / (mb ? 1024 * 1024 : 1024);
    return number.toLocaleString('es', { maximumFractionDigits: 1 }) + (mb ? ' MB' : ' KB');
  }
  function previewMedia(tag, url, name) {
    const element = node(tag);
    if (tag === 'img') element.alt = name;
    else {
      element.controls = true;
      element.preload = 'metadata';
      element.setAttribute('aria-label', name);
      if (tag === 'video') element.playsInline = true;
    }
    element.src = url;
    return element;
  }
  async function open(attachment, toast) {
    if (!attachment) return;
    if (currentDialog?.open) currentDialog.close();
    const dialog = node('dialog', 'ag-media');
    currentDialog = dialog;
    const heading = node('h2', '', attachment.name || 'Archivo adjunto');
    heading.id = 'ag-media-name';
    dialog.setAttribute('aria-labelledby', heading.id);
    const head = node('header', 'ag-media-head');
    const titleBlock = node('div');
    titleBlock.append(heading, node('p', '', formatSize(Number(attachment.size) || 0)));
    const close = node('button', 'ag-media-close', 'Cerrar');
    close.type = 'button';
    head.append(titleBlock, close);
    const stage = node('div', 'ag-media-stage', 'Abriendo el archivo…');
    stage.setAttribute('aria-live', 'polite');
    const foot = node('footer', 'ag-media-foot');
    foot.hidden = true;
    dialog.append(head, stage, foot);
    document.body.append(dialog);
    const urls = [];
    function objectUrl(blob) {
      const url = URL.createObjectURL(blob);
      urls.push(url);
      return url;
    }
    dialog.addEventListener('close', () => {
      dialog.querySelectorAll('audio, video').forEach(element => element.pause());
      dialog.remove();
      urls.forEach(url => URL.revokeObjectURL(url));
      if (currentDialog === dialog) currentDialog = null;
    }, { once: true });
    close.addEventListener('click', () => dialog.close());
    dialog.addEventListener('click', event => {
      if (event.target !== dialog) return;
      const rect = dialog.getBoundingClientRect();
      if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) dialog.close();
    });
    dialog.showModal();
    close.focus({ preventScroll: true });
    try {
      const blob = await original(attachment);
      if (!dialog.open) return;
      const name = attachment.name || 'archivo';
      const type = blob.type || mimeOf(attachment);
      const url = objectUrl(blob);
      const download = node('a', 'ag-media-download', 'Descargar archivo');
      download.download = name;
      download.href = url;
      foot.append(download);
      foot.hidden = false;
      let view;
      if (raster.test(type)) view = previewMedia('img', url, name);
      else if (type.startsWith('audio/')) view = previewMedia('audio', url, name);
      else if (type.startsWith('video/')) view = previewMedia('video', url, name);
      else if (type === 'application/pdf') {
        view = node('object', 'ag-media-pdf');
        view.type = 'application/pdf';
        view.data = url;
        view.setAttribute('aria-label', name);
        view.textContent = 'Podés descargar el PDF para leerlo en tu dispositivo.';
      } else if (isText(type)) {
        const text = await blob.slice(0, textLimit * 4 + 4).text();
        if (!dialog.open) return;
        view = node('pre', 'ag-media-text', text.slice(0, textLimit));
        if (text.length > textLimit) foot.prepend(node('span', '', 'Vista previa de los primeros 20.000 caracteres.'));
      } else {
        view = node('p', 'ag-media-note', 'Descargá este archivo para abrirlo en su aplicación.');
      }
      if (['IMG', 'AUDIO', 'VIDEO'].includes(view.tagName)) {
        view.addEventListener('error', () => {
          stage.replaceChildren(node('p', 'ag-media-note', 'Este navegador no puede mostrar el archivo. Podés descargarlo para abrirlo.'));
        }, { once: true });
      }
      stage.replaceChildren(view);
    } catch (error) {
      if (!dialog.open) return;
      const message = error.name === 'Error' ? error.message : 'El navegador no pudo recuperar este archivo.';
      stage.replaceChildren(node('p', 'ag-media-note', message));
      if (typeof toast === 'function') toast(message);
    }
  }
  window.AgoraMedia = Object.freeze({ prepare, open });
})();
