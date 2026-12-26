// Servidor de sincronização do Encomendas 3D. Sem dependências: só Node e SQLite embutido.
// Variáveis: SENHA (obrigatória, 8+ caracteres). No Railway, exige um volume para não perder dados.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

const SENHA = process.env.SENHA || '';
const ORIGEM = process.env.ORIGEM || 'https://andrefdc2511.github.io';
const noRailway = !!process.env.RAILWAY_ENVIRONMENT_ID || !!process.env.RAILWAY_ENVIRONMENT;
const volume = process.env.RAILWAY_VOLUME_MOUNT_PATH || (noRailway ? '' : process.env.DADOS || './dados');
const senhaOk = SENHA.length >= 8;
const pronto = !!volume && senhaOk;
const sha = s => createHash('sha256').update(s).digest('hex');
// Trocar a SENHA muda esta marca e desconecta todos os aparelhos.
const marcaSenha = senhaOk ? createHmac('sha256', SENHA).update('encomendas3d').digest('hex') : '';

let db, banco;
if (volume) {
  fs.mkdirSync(volume, { recursive: true });
  db = new DatabaseSync(path.join(volume, 'encomendas.db'));
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS itens(id TEXT PRIMARY KEY, dados TEXT, rev INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS itens_rev ON itens(rev);
    CREATE TABLE IF NOT EXISTS fotos(id TEXT PRIMARY KEY, jpg BLOB NOT NULL);
    CREATE TABLE IF NOT EXISTS ops(id TEXT PRIMARY KEY, quando INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS acessos(token TEXT PRIMARY KEY, marca TEXT NOT NULL, criado INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT NOT NULL);`);
  db.prepare("INSERT OR IGNORE INTO meta VALUES('banco',?)").run(randomBytes(12).toString('hex'));
  banco = db.prepare("SELECT v FROM meta WHERE k='banco'").get().v;
}

class Erro extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const idOk = s => typeof s === 'string' && /^[\w-]{1,64}$/.test(s);
const texto = n => v => typeof v === 'string' ? v.slice(0, n) : undefined;
const numero = v => Number.isFinite(v) && v >= 0 ? v : undefined;
const inteiro = v => Number.isSafeInteger(v) && v >= 0 ? v : undefined;
const sim = v => typeof v === 'boolean' ? v : undefined;
const data = v => v === '' || /^\d{4}-\d\d-\d\d$/.test(v) ? v : undefined;
const CAMPOS = { cliente: texto(80), item: texto(1000), valor: inteiro, prazo: data, qtd: inteiro, peso: numero, horas: numero,
  minutos: numero, lucro: numero, foto: v => v === '' || idOk(v) ? v : undefined, pronto: sim, entregue: sim, pago: sim, pagoEm: data, criado: inteiro };
const CONFIG = { g: numero, h: numero, f: numero };
function limpar(id, d) {
  const regras = id === '_config' ? CONFIG : CAMPOS, r = {};
  if (!d || typeof d !== 'object') throw new Erro(400, 'dados inválidos');
  for (const k in regras) { const v = Object.hasOwn(d, k) ? regras[k](d[k]) : undefined; if (v !== undefined) r[k] = v; }
  return r;
}

function aplicar(op) {
  if (!op || !idOk(op.op) || !idOk(op.id) || !['put', 'juntar', 'patch', 'del'].includes(op.t)) throw new Erro(400, 'operação inválida');
  // Um reenvio (resposta perdida no caminho) não pode ser aplicado duas vezes.
  if (!db.prepare('INSERT OR IGNORE INTO ops VALUES(?,?)').run(op.op, Date.now()).changes) return;
  const linha = db.prepare('SELECT dados FROM itens WHERE id=?').get(op.id);
  const antes = linha?.dados ? JSON.parse(linha.dados) : null;
  let depois;
  if (op.t === 'put') depois = limpar(op.id, op.dados);
  else if (op.t === 'juntar') { if (linha) return; depois = limpar(op.id, op.dados); }
  else if (op.t === 'patch') { if (!antes) return; depois = { ...antes, ...limpar(op.id, op.dados) }; }
  else { if (!antes) return; depois = null; }
  const rev = db.prepare('SELECT COALESCE(MAX(rev),0)+1 AS r FROM itens').get().r;
  db.prepare('INSERT INTO itens VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET dados=excluded.dados, rev=excluded.rev')
    .run(op.id, depois && JSON.stringify(depois), rev);
  if (antes?.foto && antes.foto !== depois?.foto &&
      !db.prepare("SELECT 1 FROM itens WHERE json_extract(dados,'$.foto')=? LIMIT 1").get(antes.foto))
    db.prepare('DELETE FROM fotos WHERE id=?').run(antes.foto);
}

function sincronizar(corpo) {
  if (corpo.banco !== banco) return { banco, reiniciar: true };
  const ops = corpo.ops ?? [], desde = corpo.desde;
  if (!Array.isArray(ops) || ops.length > 200 || !Number.isSafeInteger(desde)) throw new Erro(400, 'pedido inválido');
  db.exec('BEGIN IMMEDIATE');
  try { ops.forEach(aplicar); db.prepare('DELETE FROM ops WHERE quando<?').run(Date.now() - 90 * 864e5); db.exec('COMMIT'); }
  catch (e) { db.exec('ROLLBACK'); throw e; }
  const itens = db.prepare('SELECT id,dados,rev FROM itens WHERE rev>? ORDER BY rev').all(desde);
  return { banco, desde: itens.length ? itens.at(-1).rev : desde, itens: itens.map(i => ({ id: i.id, dados: i.dados && JSON.parse(i.dados) })) };
}

// Tentativas erradas de senha, por endereço e no total.
const falhas = new Map(); let falhasTotal = [];
function freio(ip) {
  const limite = Date.now() - 15 * 60e3;
  for (const [k, v] of falhas) { const r = v.filter(t => t > limite); r.length ? falhas.set(k, r) : falhas.delete(k); }
  falhasTotal = falhasTotal.filter(t => t > limite);
  if ((falhas.get(ip)?.length ?? 0) >= 10 || falhasTotal.length >= 200) throw new Erro(429, 'muitas tentativas');
}
function entrar(corpo, ip) {
  freio(ip);
  const a = Buffer.from(sha(String(corpo.senha ?? ''))), b = Buffer.from(sha(SENHA));
  if (!timingSafeEqual(a, b)) { falhas.set(ip, [...falhas.get(ip) ?? [], Date.now()]); falhasTotal.push(Date.now()); throw new Erro(401, 'senha errada'); }
  const token = randomBytes(32).toString('hex');
  db.prepare('DELETE FROM acessos WHERE marca<>?').run(marcaSenha);
  db.prepare('INSERT INTO acessos VALUES(?,?,?)').run(sha(token), marcaSenha, Date.now());
  return { token, banco };
}
function exigirAcesso(req) {
  const t = /^Bearer ([0-9a-f]{64})$/.exec(req.headers.authorization || '')?.[1];
  if (!t || !db.prepare('SELECT 1 FROM acessos WHERE token=? AND marca=?').get(sha(t), marcaSenha)) throw new Erro(401, 'entre de novo');
}

async function ler(req, max) {
  const partes = []; let n = 0;
  for await (const p of req) { n += p.length; if (n > max) throw new Erro(413, 'grande demais'); partes.push(p); }
  return Buffer.concat(partes);
}
async function json(req) {
  const b = await ler(req, 3e6);
  try { const j = JSON.parse(b); if (j && typeof j === 'object') return j; } catch {}
  throw new Erro(400, 'pedido inválido');
}

async function rota(req, res) {
  const { pathname: p } = new URL(req.url, 'http://x'), m = req.method;
  const ok = (v, s = 200) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(v)); };
  if (m === 'OPTIONS') { res.writeHead(204); return res.end(); }
  if (p === '/api/saude' && m === 'GET') return ok({ app: 'encomendas3d', volume: !!volume, senha: senhaOk, pronto });
  if (!pronto) throw new Erro(503, 'falta configurar o volume ou a SENHA');
  if (p === '/api/entrar' && m === 'POST') return ok(entrar(await json(req), req.headers['x-real-ip'] || req.socket.remoteAddress));
  exigirAcesso(req);
  if (p === '/api/sync' && m === 'POST') return ok(sincronizar(await json(req)));
  const foto = /^\/api\/fotos\/([\w-]{1,64})$/.exec(p)?.[1];
  if (foto && m === 'PUT') {
    const b = await ler(req, 3e6);
    if (b[0] !== 0xff || b[1] !== 0xd8) throw new Erro(400, 'não é JPEG');
    db.prepare('INSERT OR REPLACE INTO fotos VALUES(?,?)').run(foto, b);
    return ok({});
  }
  if (foto && m === 'GET') {
    const f = db.prepare('SELECT jpg FROM fotos WHERE id=?').get(foto);
    if (!f) throw new Erro(404, 'sem foto');
    res.writeHead(200, { 'content-type': 'image/jpeg' }); return res.end(f.jpg);
  }
  throw new Erro(404, 'não existe');
}

const servidor = http.createServer((req, res) => {
  res.setHeader('access-control-allow-origin', ORIGEM);
  res.setHeader('access-control-allow-headers', 'authorization,content-type');
  res.setHeader('access-control-allow-methods', 'GET,POST,PUT');
  res.setHeader('access-control-max-age', '86400');
  res.setHeader('cache-control', 'no-store');
  res.setHeader('x-content-type-options', 'nosniff');
  rota(req, res).catch(e => {
    if (!e.status) console.error(e);
    if (res.headersSent) return res.destroy();
    res.writeHead(e.status || 500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ erro: e.status ? e.message : 'erro no servidor' }));
  });
});
servidor.listen(process.env.PORT || 3000, () => console.log(pronto ? 'Pronto.' : `Falta configurar: ${[!volume && 'volume', !senhaOk && 'SENHA (8+ caracteres)'].filter(Boolean).join(' e ')}`));
process.on('SIGTERM', () => servidor.close(() => { db?.close(); process.exit(0); }));
