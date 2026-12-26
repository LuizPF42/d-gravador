'use strict';

self.configurarExportacao = ({ $, fmt, fmtDur, getResult }) => {
  const tStamp = (t, sep) => { t = Math.max(0, t); const p = (n, l=2) => String(n).padStart(l, '0');
    return `${p(Math.floor(t/3600))}:${p(Math.floor(t/60)%60)}:${p(Math.floor(t)%60)}${sep}${p(Math.floor(t*1000)%1000,3)}`; };
  function dl(name, data, type) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([data], { type }));
    a.download = name; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  }

  const turnLine = (text, speaker, start, includeTime) =>
    (includeTime ? '[' + fmt(start) + '] ' : '') + (speaker ? speaker + ': ' : '') + text;

  // ---- Formatos de exportação -------------------------------------------------
  function baseName(recording) {
    return (recording.name || 'transcricao').replace(/\.[^.]+$/, '');
  }

  function transcriptOut({ turns, disp, includeTime }) {
    return turns.map(t => turnLine(t.text.trim(), t.speaker != null ? disp(t.speaker) : null, t.start, includeTime)).join('\n');
  }

  function txtOut(data) {
    const { recording, modelLabel, seconds, coverage } = data;
    return `# ${recording.name} · ${fmtDur(recording.duration)} de áudio\n`
      + `# ${modelLabel} · levou ${fmtDur(seconds)} (${(recording.duration / seconds).toFixed(1)}x tempo real) · `
      + `cobertura ${(coverage * 100).toFixed(0)}%\n\n` + transcriptOut(data);
  }

  function toSub({ turns, disp }, sep, vtt) {
    const cues = turns.map((t, i) =>
      `${vtt ? '' : (i + 1) + '\n'}${tStamp(t.start, sep)} --> ${tStamp(Math.max(t.end, t.start + 0.5), sep)}\n` +
      `${t.speaker != null ? disp(t.speaker) + ': ' : ''}${t.text.trim()}`);
    return (vtt ? 'WEBVTT\n\n' : '') + cues.join('\n\n') + '\n';
  }

  function jsonOut({ result, turns, disp, recording, seconds, coverage, mode }) {
    return JSON.stringify({
      ...result,
      execucao: {
        levou_s: +seconds.toFixed(1), vezes_tempo_real: +(recording.duration / seconds).toFixed(2),
        cobertura: +coverage.toFixed(3), modo: mode, quando: new Date().toISOString(),
      },
      speakers: Object.fromEntries([...new Set(turns.map(t => t.speaker).filter(s => s != null))].map(s => [s, disp(s)])),
      // `de`, `ate` e `frases` servem às correções da tela e não interessam fora dela.
      turns: turns.map(({ de, ate, frases, ...t }) => ({ ...t, name: t.speaker != null ? disp(t.speaker) : null })),
    }, null, 2);
  }

  function flashBtn(b, t) {                          // reentrante: guarda o rótulo uma vez e cancela o timer pendente
    b.dataset.label ??= b.textContent;
    clearTimeout(+b.dataset.tid || 0);
    b.textContent = t;
    b.dataset.tid = setTimeout(() => { b.textContent = b.dataset.label; }, 1500);
  }
  // ---- Exportação REFI-QDA Project 1.0 -----------------------------------------
  const qdpxUtf8 = new TextEncoder();
  const qdpxXml = value => String(value)
    .replace(/[^\u0009\u000a\u000d\u0020-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]/gu, '\ufffd')
    .replace(/[&<>"'\r\n\t]/g, c => ({
      '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&apos;',
      '\r':'&#13;', '\n':'&#10;', '\t':'&#9;'
    }[c]));

  function qdpxGuid() {
    // randomUUID exige contexto seguro. getRandomValues também funciona em file://.
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    bytes[6] = (bytes[6] & 15) | 64;
    bytes[8] = (bytes[8] & 63) | 128;
    const hex = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
    return [hex.slice(0,8), hex.slice(8,12), hex.slice(12,16), hex.slice(16,20), hex.slice(20)].join('-');
  }

  const qdpxCodeBook = codes => codes.size ? '<CodeBook><Codes>' + [...codes.values()].map(code =>
    '<Code guid="' + code.guid + '" name="' + qdpxXml(code.name) + '" isCodable="true"/>'
  ).join('\n') + '</Codes></CodeBook>\n' : '';
  const qdpxCoding = code => code ? '<Coding guid="' + qdpxGuid()
    + '"><CodeRef targetGUID="' + code.guid + '"/></Coding>' : '';
  const qdpxProject = (title, codes, sources) => '<?xml version="1.0" encoding="UTF-8"?>\n'
    + '<Project xmlns="urn:QDA-XML:project:1.0" name="' + qdpxXml(title)
    + '" origin="D·Gravador" creationDateTime="' + new Date().toISOString() + '">\n'
    + qdpxCodeBook(codes) + '<Sources>' + sources + '</Sources>\n</Project>\n';

  function qdpxEntries(recording, turns, speakerName, includeTime) {
    const { blob, name, duration } = recording;
    const extension = name.match(/\.([a-z0-9]{1,10})$/i)?.[1].toLowerCase();
    const audioExtensions = { 'audio/wav':'wav', 'audio/x-wav':'wav', 'audio/mpeg':'mp3',
      'audio/mp4':'m4a', 'audio/webm':'webm', 'audio/ogg':'ogg', 'audio/flac':'flac',
      'audio/aac':'aac', 'video/webm':'webm', 'video/mp4':'mp4', 'video/quicktime':'mov' };
    const mime = blob.type.split(';')[0];
    const ext = extension || audioExtensions[mime] || 'bin';
    const isVideo = mime.startsWith('video/') || (!mime.startsWith('audio/') &&
      ['mp4','mov','avi','mkv','m4v','mpeg','mpg','ogv','3gp'].includes(ext));
    const source = isVideo ? 'VideoSource' : 'AudioSource';
    const selection = isVideo ? 'VideoSelection' : 'AudioSelection';
    const mediaName = name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '-').replace(/[. ]+$/, '') || 'gravacao';
    const displayMediaName = extension ? mediaName : mediaName + '.' + ext;
    const mediaFile = qdpxGuid() + '.' + ext;
    const transcriptFile = qdpxGuid() + '.txt';
    const projectTitle = name.replace(/\.[^.]+$/, '') || 'Entrevista';
    const codes = new Map();
    const syncPoints = [], transcriptSelections = [], mediaSelections = [], lines = [];
    let position = 0;
    const limit = Math.round(duration * 1000);
    const toMs = (value, fallback) => Number.isFinite(value)
      ? Math.min(limit, Math.max(0, Math.round(value * 1000))) : fallback;

    for (const [index, turn] of turns.entries()) {
      const begin = toMs(turn.start, 0);
      const end = Math.max(begin, toMs(turn.end, begin));
      const text = turn.text.replace(/\r\n?/g, '\n');
      let code;
      // Um código por nome exibido. Dar o mesmo nome a dois grupos de voz é como se corrige
      // uma pessoa que a diarização partiu em duas.
      if (turn.speaker != null) {
        const nome = speakerName(turn.speaker);
        if (!codes.has(nome)) codes.set(nome, { guid: qdpxGuid(), name: nome });
        code = codes.get(nome);
      }
      const speaker = code?.name.replace(/\s+/g, ' ');
      const line = turnLine(text, speaker, begin / 1000, includeTime);
      const endPosition = position + Array.from(line).length;
      const from = qdpxGuid(), to = qdpxGuid();
      const label = qdpxXml('Turno ' + (index + 1) + (speaker ? ' · ' + speaker : ''));
      syncPoints.push('<SyncPoint guid="' + from + '" position="' + position + '" timeStamp="' + begin + '"/>',
        '<SyncPoint guid="' + to + '" position="' + endPosition + '" timeStamp="' + end + '"/>');
      transcriptSelections.push('<TranscriptSelection guid="' + qdpxGuid() + '" name="' + label
        + '" fromSyncPoint="' + from + '" toSyncPoint="' + to + '">' + qdpxCoding(code) + '</TranscriptSelection>');
      mediaSelections.push('<' + selection + ' guid="' + qdpxGuid() + '" name="' + label
        + '" begin="' + begin + '" end="' + end + '">' + qdpxCoding(code) + '</' + selection + '>');
      lines.push(line);
      position = endPosition + 1; // LF que separa os turnos no arquivo UTF-8.
    }

    const mediaSource = '<' + source + ' guid="' + qdpxGuid() + '" name="' + qdpxXml(displayMediaName)
      + '" path="internal://' + mediaFile + '">\n'
      + '<Transcript guid="' + qdpxGuid() + '" name="' + qdpxXml(projectTitle + ' (transcrição).txt')
      + '" plainTextPath="internal://' + transcriptFile + '">\n'
      + syncPoints.join('\n') + '\n' + transcriptSelections.join('\n') + '\n</Transcript>\n'
      + mediaSelections.join('\n') + '\n</' + source + '>';
    return [
      { name: 'project.qde', data: new Blob([qdpxProject(projectTitle, codes, mediaSource)]) },
      { name: 'Sources/' + transcriptFile, data: new Blob([lines.join('\n')]) },
      { name: 'Sources/' + mediaFile, data: blob },
    ];
  }

  // ZIP sem compressão. O Blob mantém a mídia original, e o CRC lê em partes pequenas.
  async function qdpxZip(entries) {
    const max = 0xfffffffe;
    const overhead = 22 + entries.reduce((sum, entry) => sum + 76 + 2 * qdpxUtf8.encode(entry.name).length, 0);
    if (entries.reduce((sum, entry) => sum + entry.data.size, overhead) > max)
      throw new Error('O projeto ultrapassa o limite de 4 GB desta exportação.');

    const crcTable = Uint32Array.from({ length: 256 }, (_, value) => {
      for (let bit = 0; bit < 8; bit++)
        value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0);
      return value;
    });
    const parts = [], directory = [];
    let offset = 0, directoryLength = 0;
    const dosDate = 0x21; // 1980-01-01, primeira data representável em ZIP.
    for (const { name, data } of entries) {
      let crc = 0xffffffff;
      const reader = data.stream().getReader();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          for (const byte of value) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 255];
        }
      } finally {
        reader.releaseLock();
      }
      crc = (crc ^ 0xffffffff) >>> 0;
      const filename = qdpxUtf8.encode(name);
      const header = new DataView(new ArrayBuffer(30 + filename.length));
      header.setUint32(0, 0x04034b50, true);
      header.setUint16(4, 20, true);
      header.setUint16(6, 0x800, true); // nomes UTF-8
      header.setUint16(12, dosDate, true);
      header.setUint32(14, crc, true);
      header.setUint32(18, data.size, true);
      header.setUint32(22, data.size, true);
      header.setUint16(26, filename.length, true);
      new Uint8Array(header.buffer).set(filename, 30);

      const central = new DataView(new ArrayBuffer(46 + filename.length));
      central.setUint32(0, 0x02014b50, true);
      central.setUint16(4, 20, true);
      new Uint8Array(central.buffer).set(new Uint8Array(header.buffer, 4, 26), 6);
      central.setUint32(42, offset, true);
      new Uint8Array(central.buffer).set(filename, 46);

      parts.push(header.buffer, data);
      directory.push(central.buffer);
      directoryLength += central.byteLength;
      offset += header.byteLength + data.size;
    }
    const end = new DataView(new ArrayBuffer(22));
    end.setUint32(0, 0x06054b50, true);
    end.setUint16(8, entries.length, true);
    end.setUint16(10, entries.length, true);
    end.setUint32(12, directoryLength, true);
    end.setUint32(16, offset, true);
    return new Blob([...parts, ...directory, end.buffer], { type: 'application/zip' });
  }

  function qualilabEntries(recording, turns, censor, includeTime, disp, names) {
    const codes = new Map();
    const aliases = new Map();
    for (const { speaker } of turns) {
      if (speaker == null || codes.has(disp(speaker))) continue;
      const alias = 'Participante ' + (codes.size + 1);
      codes.set(disp(speaker), { guid: qdpxGuid(), name: censor ? alias : disp(speaker) });
      if (censor && Object.hasOwn(names, speaker)) {
        const name = names[speaker].normalize('NFC').toLocaleLowerCase('pt-BR');
        aliases.set(name, aliases.has(name) ? '[nome censurado]' : alias);
      }
    }
    const escapePattern = name => name.replace(/[.*+?^$(){}|[\]\\]/g, '\\$&');
    const alternatives = [...aliases.keys()].sort((a, b) => b.length - a.length).map(escapePattern);
    const pattern = alternatives.length ? new RegExp(
      '(?<![\\p{L}\\p{M}\\p{N}])(?:' + alternatives.join('|') + ')(?![\\p{L}\\p{M}\\p{N}])', 'giu') : null;
    const title = censor ? 'Entrevista' : recording.name.replace(/\.[^.]+$/, '') || 'Entrevista';
    const transcriptFile = qdpxGuid() + '.txt';
    const lines = [], selections = [];
    let position = 0;
    for (const [index, turn] of turns.entries()) {
      const code = turn.speaker != null ? codes.get(disp(turn.speaker)) : null;
      const original = turn.text.replace(/\r\n?/g, '\n').trim().normalize('NFC');
      const text = pattern ? original.replace(pattern, name =>
        aliases.get(name.toLocaleLowerCase('pt-BR')) ?? '[nome censurado]') : original;
      const line = turnLine(text, code?.name, turn.start, includeTime);
      const end = position + Array.from(line).length;
      if (code && end > position) selections.push('<PlainTextSelection guid="' + qdpxGuid()
        + '" name="Turno ' + (index + 1) + '" startPosition="' + position + '" endPosition="' + end + '">'
        + qdpxCoding(code) + '</PlainTextSelection>');
      lines.push(line);
      position = end + 1;
    }
    const source = '<TextSource guid="' + qdpxGuid() + '" name="' + qdpxXml(title)
      + '" plainTextPath="internal://' + transcriptFile + '">\n' + selections.join('\n') + '\n</TextSource>';
    return { title, entries: [
      { name: 'project.qde', data: new Blob([qdpxProject(title, codes, source)]) },
      { name: 'Sources/' + transcriptFile, data: new Blob([lines.join('\n')]) },
    ] };
  }

  $('copy').onclick = () => {
    const data = getResult();
    if (!data) return;
    navigator.clipboard.writeText(transcriptOut(data))
      .then(() => flashBtn($('copy'), 'Copiado!'), () => flashBtn($('copy'), 'Falhou'));
  };
  $('txt').onclick = () => {
    const data = getResult();
    if (data) dl(baseName(data.recording) + '.txt', txtOut(data), 'text/plain');
  };
  $('srt').onclick = () => {
    const data = getResult();
    if (data) dl(baseName(data.recording) + '.srt', toSub(data, ',', false), 'text/plain');
  };
  $('vtt').onclick = () => {
    const data = getResult();
    if (data) dl(baseName(data.recording) + '.vtt', toSub(data, '.', true), 'text/plain');
  };
  $('json').onclick = () => {
    const data = getResult();
    if (data) dl(baseName(data.recording) + '.json', jsonOut(data), 'application/json');
  };

  async function exportarProjeto(button, status, preparar, progresso, sucesso, erro) {
    button.disabled = true;
    status.textContent = progresso;
    try {
      const { title, entries } = preparar();
      const archive = await qdpxZip(entries);
      dl(title + '.qdpx', archive, archive.type);
      status.textContent = sucesso;
    } catch (error) {
      status.textContent = erro + ' ' + error.message;
    } finally {
      button.disabled = false;
    }
  }

  $('qdpx').onclick = () => {
    const data = getResult();
    if (!data?.turns.length) return;
    const { recording, turns, disp, includeTime } = data;
    return exportarProjeto($('qdpx'), $('qdpx-status'), () => ({
      title: baseName(recording) || 'entrevista',
      entries: qdpxEntries(recording, turns, disp, includeTime),
    }), 'Preparando projeto…', 'Projeto QDPX pronto.', 'Não foi possível exportar o QDPX.');
  };

  $('qualilab').onclick = () => {
    const data = getResult();
    if (!data?.turns.length) return;
    const { recording, turns, censor, includeTime, disp, names } = data;
    return exportarProjeto($('qualilab'), $('qdpx-status'), () => {
      const { title, entries } = qualilabEntries(recording, turns, censor, includeTime, disp, names);
      return { title: title + '-QualiLab', entries };
    }, 'Preparando projeto para QualiLab…', 'Importe o arquivo QDPX no QualiLab.', 'Não foi possível exportar para QualiLab.');
  };
};
