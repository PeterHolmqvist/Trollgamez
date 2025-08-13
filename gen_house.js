// gen_house.js
const { Connection, Keypair, LAMPORTS_PER_SOL } = require('@solana/web3.js');

(async () => {
  const kp = Keypair.generate();
  console.log('HOUSE_PUBKEY=', kp.publicKey.toBase58());
  console.log('HOUSE_PRIVATE_KEY(JSON)=', JSON.stringify(Array.from(kp.secretKey)));

  const conn = new Connection('https://api.devnet.solana.com', 'confirmed');
  const sig = await conn.requestAirdrop(kp.publicKey, 2 * LAMPORTS_PER_SOL);
  await conn.confirmTransaction(sig, 'confirmed');
  const bal = await conn.getBalance(kp.publicKey);
  console.log('Airdropped. Balance SOL =', bal / LAMPORTS_PER_SOL);
})();
