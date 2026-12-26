// openai.js — as duas chamadas que o bot faz: transcrever audio e escrever
// texto. Toda resposta ja volta com o custo calculado, porque o relatorio de
// gasto e parte do produto aqui, nao um extra.
const fs = require('fs');
const path = require('path');
const precos = require('./precos');
const media = require('./media');

function segredo(nome) {
  try { return fs.readFileSync(`/run/secrets/${nome}`, 'utf8').trim(); } catch { return ''; }
}
const CHAVE = segredo('OPENAI_API_KEY') || process.env.OPENAI_API_KEY || '';

// Um motor so: whisper-1 e os gpt-4o-*-transcribe desligam em 26/02/2027. Ele nao devolve
// marcacao de tempo; no .srt o tempo vem do corte nas pausas (media.frases).
const MODELO_RAPIDO  = process.env.MODELO_TRANSCRICAO || 'gpt-transcribe';
const MODELO_TEXTO   = process.env.MODELO_TEXTO || 'gpt-5.6-luna';

const PROMPT_VIES = 'Transcricao em portugues do Brasil, com pontuacao e paragrafos naturais.';

async function chamar(arquivo, idioma) {
  const fd = new FormData();
  fd.append('file', new Blob([fs.readFileSync(arquivo)]), path.basename(arquivo));
  fd.append('model', MODELO_RAPIDO);
  if (idioma) fd.append('language', idioma);
  fd.append('prompt', PROMPT_VIES);
  fd.append('response_format', 'json');
  const r = await fetch('https://api.openai.com/v1/audio/transcriptions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${CHAVE}` },
    body: fd,
    signal: AbortSignal.timeout(600000),
  });
  const j = await r.json();
  if (!r.ok) throw new Error(`OpenAI ${r.status}: ${j.error?.message || 'falhou'}`);
  return j;
}

// O texto bom e o da transcricao corrida; o bloco curto erra palavra nas pontas quando nao ha
// pausa. Alinha as duas palavra a palavra e devolve o texto corrido repartido nos blocos.
const chave = (p) => p.toLowerCase().normalize('NFD').replace(/[^a-z0-9]/g, '');
function repartir(corrido, blocos) {
  const F = corrido.split(/\s+/).filter(Boolean), B = [];
  blocos.forEach((b, i) => (b.texto || '').split(/\s+/).filter(Boolean).forEach((p) => B.push([chave(p), i])));
  const n = F.length, m = B.length, f = F.map(chave), dir = new Uint8Array((n + 1) * (m + 1));
  let ant = new Uint16Array(m + 1);
  for (let i = 1; i <= n; i++) {
    const at = new Uint16Array(m + 1);
    for (let j = 1; j <= m; j++) {
      const d = f[i - 1] && f[i - 1] === B[j - 1][0] ? ant[j - 1] + 1 : 0;
      if (d && d >= ant[j] && d >= at[j - 1]) { at[j] = d; dir[i * (m + 1) + j] = 1; }
      else if (ant[j] >= at[j - 1]) { at[j] = ant[j]; dir[i * (m + 1) + j] = 2; }
      else { at[j] = at[j - 1]; dir[i * (m + 1) + j] = 3; }
    }
    ant = at;
  }
  const dono = new Array(n).fill(-1);
  for (let i = n, j = m; i > 0 && j > 0;) { const d = dir[i * (m + 1) + j]; if (d === 1) { dono[--i] = B[--j][1]; } else if (d === 2) i--; else j--; }
  // palavra sem par: reparte entre os blocos vizinhos, na ordem
  for (let i = 0; i < n;) {
    if (dono[i] >= 0) { i++; continue; }
    let k = i; while (k < n && dono[k] < 0) k++;
    const de = i ? dono[i - 1] : 0, ate = k < n ? dono[k] : blocos.length - 1;
    for (let q = i; q < k; q++) dono[q] = de + Math.round((ate - de) * (q - i + 1) / (k - i + 1));
    i = k;
  }
  const linhas = blocos.map(() => []); F.forEach((p, i) => linhas[dono[i]].push(p));
  return blocos.map((b, i) => ({ ...b, texto: linhas[i].join(' ') }));
}

async function transcrever({ arquivo, comTempos = false, idioma = 'pt', offset = 0, segundos = 0 }) {
  const t0 = Date.now(), modelo = MODELO_RAPIDO;
  if (!comTempos) {
    const j = await chamar(arquivo, idioma);
    const seg = Number(j.usage?.seconds || segundos || 0);
    return { texto: (j.text || '').trim(), segmentos: [], modelo, segundos: seg,
             custo: precos.custoTranscricao(modelo, j.usage, seg), ms: Date.now() - t0 };
  }
  const pasta = fs.mkdtempSync(path.join(path.dirname(arquivo), 'srt-'));
  try {
    let blocos = await media.frases(arquivo, pasta), prox = 0;
    const corrida = chamar(arquivo, idioma);
    corrida.catch(() => {});                  // o erro sobe no await abaixo
    await Promise.all(Array.from({ length: 6 }, async () => {
      while (prox < blocos.length) {
        const b = blocos[prox++];
        const j = await chamar(b.caminho, idioma).catch(() => chamar(b.caminho, idioma));   // uma nova tentativa por bloco
        b.texto = (j.text || '').trim();
      }
    }));
    const total = blocos.reduce((s, b) => s + b.fim - b.inicio, 0) + segundos;   // blocos + corrida
    if (blocos.length) blocos = repartir((await corrida).text || '', blocos);
    // offset realinha os tempos quando o audio veio fatiado
    const segmentos = blocos.filter((b) => b.texto).map((b) => ({ inicio: b.inicio + offset, fim: b.fim + offset, texto: b.texto }));
    return { texto: segmentos.map((s) => s.texto).join(' '), segmentos, modelo, segundos: total,
             custo: precos.custoTranscricao(modelo, null, total), ms: Date.now() - t0 };
  } finally { fs.rmSync(pasta, { recursive: true, force: true }); }
}

async function escrever({ sistema, usuario, json = false, modelo = MODELO_TEXTO, temperatura = 0.8 }) {
  const t0 = Date.now();
  const r = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${CHAVE}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: modelo,
      reasoning_effort: 'none',
      temperature: temperatura,
      messages: [{ role: 'system', content: sistema }, { role: 'user', content: usuario }],
      ...(json ? { response_format: { type: 'json_object' } } : {}),
    }),
    signal: AbortSignal.timeout(180000),
  });
  const j = await r.json();
  if (!r.ok) throw new Error(`OpenAI ${r.status}: ${j.error?.message || 'falhou'}`);
  const bruto = j.choices?.[0]?.message?.content || '';
  return {
    texto: bruto.trim(),
    dados: json ? JSON.parse(bruto) : null,
    modelo, custo: precos.custoTexto(modelo, j.usage), ms: Date.now() - t0,
  };
}

module.exports = { repartir, transcrever, escrever, MODELO_RAPIDO, MODELO_TEXTO, temChave: () => !!CHAVE };
