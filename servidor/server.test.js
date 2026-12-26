import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const JPG = Buffer.from([0xff, 0xd8, 1, 2, 3]);
async function subir(porta, env) {
  const p = spawn(process.execPath, [new URL('server.js', import.meta.url).pathname], { env: { PATH: process.env.PATH, PORT: porta, ...env }, stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise(r => p.stdout.once('data', r));
  const u = `http://localhost:${porta}/api/`;
  const f = async (r, corpo, token, method = 'POST') => {
    const x = await fetch(u + r, { method, headers: token ? { authorization: 'Bearer ' + token } : {}, body: corpo && (Buffer.isBuffer(corpo) ? corpo : JSON.stringify(corpo)) });
    return { s: x.status, j: x.headers.get('content-type').includes('json') ? await x.json() : Buffer.from(await x.arrayBuffer()) };
  };
  return { f, parar: () => new Promise(r => { p.once('exit', r); p.kill('SIGKILL'); }) };
}
const pasta = () => fs.mkdtempSync(path.join(os.tmpdir(), 'enc-'));

test('sincroniza, junta por campo, exclui e guarda fotos', async () => {
  const DADOS = pasta(); let s = await subir(4101, { DADOS, SENHA: 'senha-de-teste' });
  assert.equal((await s.f('sync', {})).s, 401);
  const { token, banco } = (await s.f('entrar', { senha: 'senha-de-teste' })).j;
  let n = 0; const sync = async (desde, ...ops) => (await s.f('sync', { banco, desde, ops: ops.map(o => ({ op: 'o' + n++, ...o })) }, token)).j;
  let r = await sync(0, { t: 'put', id: 'a', dados: { cliente: 'Ana', valor: 100, pago: false, pronto: false, foto: 'f1', lixo: 1 } });
  assert.deepEqual(r.itens[0].dados, { cliente: 'Ana', valor: 100, foto: 'f1', pronto: false, pago: false });
  assert.equal((await s.f('fotos/f1', JPG, token, 'PUT')).s, 200);
  assert.deepEqual((await s.f('fotos/f1', null, token, 'GET')).j, JPG);
  assert.equal((await s.f('fotos/f1', null, null, 'GET')).s, 401);
  // dois aparelhos mudam campos diferentes: ficam as duas mudanças
  await sync(r.desde, { t: 'patch', id: 'a', dados: { pago: true } });
  r = await sync(r.desde, { t: 'patch', id: 'a', dados: { pronto: true } });
  assert.equal(r.itens[0].dados.pago && r.itens[0].dados.pronto, true);
  // juntar não passa por cima do que já existe
  r = await sync(0, { t: 'juntar', id: 'a', dados: { cliente: 'Velha' } }); assert.equal(r.itens[0].dados.cliente, 'Ana');
  // reenvio não repete
  await sync(0, { op: 'rep', t: 'patch', id: 'a', dados: { valor: 5 } }); await sync(0, { t: 'patch', id: 'a', dados: { valor: 9 } });
  r = await sync(0, { op: 'rep', t: 'patch', id: 'a', dados: { valor: 5 } }); assert.equal(r.itens[0].dados.valor, 9);
  // reiniciar o servidor mantém tudo
  await s.parar(); s = await subir(4101, { DADOS, SENHA: 'senha-de-teste' });
  assert.equal((await sync(0)).itens[0].dados.valor, 9);
  r = await sync(0, { t: 'del', id: 'a' }); assert.equal(r.itens[0].dados, null);
  assert.equal((await s.f('fotos/f1', null, token, 'GET')).s, 404);
  r = await sync(0, { t: 'patch', id: 'a', dados: { valor: 1 } }, { t: 'juntar', id: 'a', dados: { valor: 1 } }); assert.equal(r.itens[0].dados, null);
  // lote com erro não grava nada
  assert.equal((await s.f('sync', { banco, desde: 0, ops: [{ op: 'z1', t: 'put', id: 'b', dados: {} }, { op: 'z2', t: 'x', id: 'b' }] }, token)).s, 400);
  assert.equal((await sync(0)).itens.length, 1);
  assert.equal((await s.f('sync', { banco: 'outro', desde: 0 }, token)).j.reiniciar, true);
  // trocar a senha desconecta
  await s.parar(); s = await subir(4101, { DADOS, SENHA: 'outra-senha-x' });
  assert.equal((await s.f('sync', { banco, desde: 0 }, token)).s, 401);
  for (let i = 0; i < 10; i++) assert.equal((await s.f('entrar', { senha: 'x' })).s, 401);
  assert.equal((await s.f('entrar', { senha: 'outra-senha-x' })).s, 429);
  await s.parar();
});

test('no Railway sem volume ou sem senha, recusa guardar', async () => {
  const s = await subir(4102, { RAILWAY_ENVIRONMENT_ID: 'x', SENHA: 'senha-de-teste' });
  assert.deepEqual((await s.f('saude', null, null, 'GET')).j, { app: 'encomendas3d', volume: false, senha: true, pronto: false });
  assert.equal((await s.f('entrar', { senha: 'senha-de-teste' })).s, 503); await s.parar();
});
