// media.js — tudo que e ffmpeg. Estrategia: seja o que for que chegue
// (opus, ogg, wav, mp3, m4a, mp4, mkv, mov...), vira sempre a MESMA coisa:
// ogg/opus 16 kHz mono 16 kbps. 1h de fala fica em ~7 MB, bem abaixo do teto
// de 25 MB por request da OpenAI, e o upload voa.
const { execFile } = require('child_process');
const fs   = require('fs');
const path = require('path');

function roda(bin, args, timeoutMs = 600000) {
  return new Promise((ok, falha) => {
    execFile(bin, args, { timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024 }, (e, out, err) => {
      if (e) { e.stderr = String(err || '').slice(-2000); return falha(e); }
      ok(String(out));
    });
  });
}

async function inspecionar(arquivo) {
  const saida = await roda('ffprobe', ['-v', 'quiet', '-print_format', 'json',
                                       '-show_format', '-show_streams', arquivo]);
  const j = JSON.parse(saida);
  const audio = (j.streams || []).find((s) => s.codec_type === 'audio');
  const video = (j.streams || []).find((s) => s.codec_type === 'video' && s.disposition?.attached_pic !== 1);
  return {
    duracao: Number(j.format?.duration || audio?.duration || 0),
    bytes:   Number(j.format?.size || 0),
    formato: j.format?.format_name || '?',
    codecAudio: audio?.codec_name || null,
    temAudio: !!audio,
    temVideo: !!video,
  };
}

// Extrai/normaliza o audio. -vn descarta a imagem: e assim que mp4/mkv/mov
// viram transcricao sem passo extra.
async function paraOpus(entrada, saida) {
  await roda('ffmpeg', ['-nostdin', '-y', '-i', entrada,
                        '-vn', '-ac', '1', '-ar', '16000',
                        '-c:a', 'libopus', '-b:a', '16k', '-application', 'voip',
                        saida]);
  return saida;
}

// Rede de seguranca: audio muito longo passa do teto da OpenAI mesmo em opus.
// Fatia por tempo e devolve o deslocamento de cada pedaco — o .srt precisa
// dele pra remontar os tempos corretos.
async function fatiar(arquivo, duracao, blocoS, pasta) {
  fs.mkdirSync(pasta, { recursive: true });
  const pedacos = [];
  for (let i = 0, t = 0; t < duracao; i++, t += blocoS) {
    const destino = path.join(pasta, `parte${String(i).padStart(3, '0')}.ogg`);
    await roda('ffmpeg', ['-nostdin', '-y', '-ss', String(t), '-t', String(blocoS),
                          '-i', arquivo, '-c', 'copy', destino]);
    if (fs.existsSync(destino) && fs.statSync(destino).size > 2000) pedacos.push({ caminho: destino, offset: t });
  }
  return pedacos;
}

// Corta nas pausas da fala, para a legenda .srt: o gpt-transcribe nao devolve
// marcacao de tempo, entao o tempo de cada bloco e o do proprio corte. Procura
// o ponto mais silencioso entre MIN e MAX segundos e apara o silencio das pontas.
const TAXA = 16000, JANELA = 320;          // 20 ms
async function frases(arquivo, pasta, { min = 1.6, max = 5.5 } = {}) {
  fs.mkdirSync(pasta, { recursive: true });
  const cru = path.join(pasta, 'fala.pcm');
  await roda('ffmpeg', ['-nostdin', '-y', '-i', arquivo, '-f', 's16le', '-ac', '1', '-ar', String(TAXA), cru]);
  const pcm = fs.readFileSync(cru); fs.unlinkSync(cru);
  const n = Math.floor(pcm.length / 2 / JANELA), nivel = new Float32Array(n);
  for (let i = 0; i < n; i++) { let s = 0; for (let k = 0; k < JANELA; k++) { const v = pcm.readInt16LE((i * JANELA + k) * 2); s += v * v; } nivel[i] = Math.sqrt(s / JANELA); }
  if (!n) return [];
  const ord = Float32Array.from(nivel).sort();
  const piso = Math.max(60, ord[Math.floor(n * 0.1)] * 1.8, ord[Math.floor(n * 0.95)] * 0.05);
  const media5 = (i) => { let s = 0, q = 0; for (let k = i - 3; k <= i + 3; k++) if (k >= 0 && k < n) { s += nivel[k]; q++; } return s / q; };
  const j = (seg) => Math.round(seg * TAXA / JANELA), t = (i) => i * JANELA / TAXA;
  const blocos = [];
  for (let i = 0; i < n;) {
    while (i < n && nivel[i] < piso) i++;
    if (i >= n) break;
    let fim = Math.min(n, i + j(max));
    if (fim < n) {
      // pausa de verdade (240 ms) logo apos o minimo ganha; senao, o ponto mais baixo do trecho
      let melhor = -1, baixo = Infinity, quieto = 0;
      for (let k = i + j(min); k < fim; k++) {
        quieto = nivel[k] < piso ? quieto + 1 : 0;
        if (quieto >= 12) { melhor = k - 6; break; }
        const m = media5(k); if (m <= baixo) { baixo = m; melhor = k; }
      }
      fim = melhor;
    }
    let a = Math.max(0, i - 5), b = fim; while (b > i && nivel[b - 1] < piso) b--; b = Math.min(n, b + 5);
    if (b - a >= 12) {
      const c = path.join(pasta, `frase${String(blocos.length).padStart(4, '0')}.wav`), dados = pcm.subarray(a * JANELA * 2, b * JANELA * 2), h = Buffer.alloc(44);
      h.write('RIFF', 0); h.writeUInt32LE(36 + dados.length, 4); h.write('WAVEfmt ', 8); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
      h.writeUInt32LE(TAXA, 24); h.writeUInt32LE(TAXA * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write('data', 36); h.writeUInt32LE(dados.length, 40);
      fs.writeFileSync(c, Buffer.concat([h, dados])); blocos.push({ caminho: c, inicio: t(a), fim: t(b) });
    }
    i = Math.max(fim, i + 1);
  }
  return blocos;
}

const MB = (b) => (b / 1048576).toFixed(1) + ' MB';
function duracaoHumana(s) {
  s = Math.round(s || 0);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
  return h ? `${h}h${String(m).padStart(2, '0')}m` : m ? `${m}m${String(r).padStart(2, '0')}s` : `${r}s`;
}

module.exports = { inspecionar, paraOpus, fatiar, frases, MB, duracaoHumana };
