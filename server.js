require('dotenv').config();
const express = require('express');
const http = require('http');
const WebSocket = require('ws');
const cors = require('cors');
const bs58 = require('bs58');
const { Connection, Keypair, PublicKey, SystemProgram, Transaction } = require('@solana/web3.js');

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ server, path: '/ws' });

app.use(cors());
app.use(express.json());
app.use(express.static('public'));

const RPC_URL = process.env.RPC_URL || 'https://api.devnet.solana.com';
const HOUSE_PUBKEY = new PublicKey(process.env.HOUSE_PUBKEY || 'CHANGE_ME');
const HOUSE_PRIVATE_KEY = process.env.HOUSE_PRIVATE_KEY || ''; // base58 or JSON array
const MIN_BET = Number(process.env.MIN_BET_LAMPORTS || 5_000_000); // 0.005 SOL
const MULT_NUM = 19, MULT_DEN = 10; // 1.9x

const conn = new Connection(RPC_URL, 'confirmed');

console.log('Server expects HOUSE_PUBKEY =', HOUSE_PUBKEY.toBase58());


function parseKeypair(raw){
  if(!raw) throw new Error('HOUSE_PRIVATE_KEY not set');
  try {
    const d = bs58.decode(raw.trim());
    if (d.length === 64) return Keypair.fromSecretKey(d);
    if (d.length === 32) return Keypair.fromSeed(d);
  } catch (_) { /* fallthrough to JSON */ }
  const arr = Uint8Array.from(JSON.parse(raw));
  if (arr.length === 64) return Keypair.fromSecretKey(arr);
  if (arr.length === 32) return Keypair.fromSeed(arr);
  throw new Error('Unsupported key length; need 32 or 64 bytes');
}
const house = parseKeypair(HOUSE_PRIVATE_KEY);

// ---- helpers ----
function genGreenPhases(difficulty){
  const totalMs = 10000, phases=[];
  const minLen = difficulty==='hard'?180:220;
  const maxLen = difficulty==='hard'?420:600;
  let t = 400 + Math.floor(Math.random()*400);
  while (t < totalMs-300) {
    const len = Math.floor(minLen + Math.random()*(maxLen-minLen));
    phases.push([t, t+len]);
    t += len + Math.floor(250 + Math.random()*700);
  }
  return phases;
}

async function getTxWithRetry(conn, sig, tries=10, delayMs=800){
  for (let i=0;i<tries;i++){
    const tx = await conn.getTransaction(sig, { maxSupportedTransactionVersion: 0 });
    if (tx) return tx;
    await new Promise(r=>setTimeout(r, delayMs));
  }
  return null;
}

// in-memory sessions (use Redis for prod)
const sessions = new Map();

// DEV faucet (optional)
if (process.env.DEV_FAUCET === 'true') {
  app.post('/faucet', async (req,res)=>{
    try {
      const { address } = req.body || {};
      if (!address) return res.status(400).json({ ok:false, error:'no address' });
      const sig = await conn.requestAirdrop(new PublicKey(address), 1_000_000_000);
      await conn.confirmTransaction(sig, 'confirmed');
      res.json({ ok:true, sig });
    } catch (e) { console.error(e); res.status(500).json({ ok:false, error:e.message }); }
  });
}

// show house balance on boot
(async ()=>{
  try {
    const bal = await conn.getBalance(house.publicKey);
    console.log('House balance (SOL):', bal/1e9);
  } catch(e){}
})();

// POST /api/start — verify bet, create session
app.post('/api/start', async (req,res)=>{
  try{
    const { betSig, user, betLamports, difficulty='auto' } = req.body;
    if(!betSig || !user || !betLamports) return res.status(400).json({ ok:false, error:'bad request' });
    if(betLamports < MIN_BET) return res.status(400).json({ ok:false, error:'min bet' });

    const userPubkey = new PublicKey(user);
    const txInfo = await getTxWithRetry(conn, betSig);
    if(!txInfo) return res.status(404).json({ ok:false, error:'bet not found' });

    const message = txInfo.transaction.message;
    const acctKeys = message.getAccountKeys();

    // fee payer must match user
    const feePayer = acctKeys.get(0);
    if (!feePayer || !feePayer.equals(userPubkey))
      return res.status(400).json({ ok:false, error:'sender mismatch' });

// defensive parse for transfers
let transferred = 0;
for (const ix of message.compiledInstructions) {
  try {
    const pid = acctKeys.get(ix.programIdIndex);
    if (!pid || !pid.equals(SystemProgram.programId)) continue;
    if (!ix.data) continue;
    const dataBuf = Buffer.from(ix.data, 'base64');
    if (dataBuf.length < 9) continue;         // need discriminator + u64
    if (dataBuf[0] !== 2) continue;           // 2 = transfer
    if (!ix.accounts || ix.accounts.length < 2) continue;

    const fromKey = acctKeys.get(ix.accounts[0]);
    const toKey   = acctKeys.get(ix.accounts[1]);
    if (!fromKey || !toKey) continue;

    const amt = dataBuf.readUIntLE(1,8);
    if (toKey.equals(HOUSE_PUBKEY) && fromKey.equals(userPubkey)) {
      transferred += amt;
    }
  } catch (_) {}
}

// DEBUG logging
console.log('DEBUG server HOUSE_PUBKEY =', HOUSE_PUBKEY.toBase58());
console.log('DEBUG user                =', userPubkey.toBase58());
console.log('DEBUG betLamports         =', betLamports);
console.log('DEBUG transferred         =', transferred);

if (transferred < betLamports)
  return res.status(400).json({ ok:false, error:'insufficient bet transfer' });

    res.json({ ok:true, sessionId, endAt, target });
  }catch(e){ console.error(e); res.status(500).json({ ok:false, error:e.message||'server error' }); }
});

// WS: receive clicks, broadcast green phase, finish & payout
wss.on('connection', (socket, req)=>{
  const url = new URL(req.url, 'http://localhost');
  const sessionId = url.searchParams.get('sessionId');
  const s = sessions.get(sessionId);
  if(!s){ socket.send(JSON.stringify({ type:'error', error:'no session' })); socket.close(); return; }

  const tick = setInterval(async ()=>{
    const now = Date.now();
    const t = now - s.startAt;
    const on = s.phases.some(([a,b]) => t>=a && t<=b);
    socket.send(JSON.stringify({ type:'phase', on }));

    if (now >= s.endAt) {
      clearInterval(tick);
      s.finished = true;

      // anti-bot stats
      const ints = s.clicks.slice(1).map((x,i)=> x - s.clicks[i]);
      const mean = ints.length? (ints.reduce((a,b)=>a+b,0)/ints.length):9999;
      const fastFrac = ints.length? (ints.filter(x=>x<30).length/ints.length):0;
      const variance = ints.length? (ints.reduce((a,b)=>a+(b-mean)*(b-mean),0)/ints.length):0;
      const stdev = Math.sqrt(variance);
      const cps = s.clicks.length/10;

      let flagged = false;
      if (cps>20 || fastFrac>0.15 || stdev<10) flagged = true;

      let win=false, payoutSig=null;
      if(!flagged && s.validClicks >= s.target) win = true;

      if (win) {
        try{
          const payout = Math.floor((s.betLamports*MULT_NUM)/MULT_DEN);
          const { blockhash } = await conn.getLatestBlockhash();
          const tx = new Transaction({ recentBlockhash:blockhash, feePayer: house.publicKey });
          tx.add(SystemProgram.transfer({ fromPubkey: house.publicKey, toPubkey: s.userPubkey, lamports: payout }));
          tx.sign(house);
          payoutSig = await conn.sendRawTransaction(tx.serialize());
        }catch(e){ socket.send(JSON.stringify({ type:'error', error:'payout failed' })); }
      }

      socket.send(JSON.stringify({ type:'end', win, payout: payoutSig, clicks: s.validClicks }));
      socket.close();
    }
  }, 120);

  socket.on('message', raw=>{
    try{
      const msg = JSON.parse(raw.toString());
      if(msg.type==='click' && !s.finished){
        const now = Date.now();
        if(now < s.startAt || now > s.endAt) return;
        s.clicks.push(now);
        const t = now - s.startAt;
        const on = s.phases.some(([a,b])=> t>=a && t<=b);
        if(on){ s.validClicks++; socket.send(JSON.stringify({ type:'score', clicks: s.validClicks })); }
      }
    }catch{}
  });

  socket.on('close', ()=>{});
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, ()=> console.log('server on http://localhost:'+PORT));

