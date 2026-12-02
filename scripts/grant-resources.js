'use strict';
const {randomUUID}=require('node:crypto');
require('dotenv').config();
async function run(){
  const [player,coins,lives,requestId=randomUUID()]=process.argv.slice(2);
  if(!player||coins===undefined||lives===undefined){
    throw new Error('Usage: node scripts/grant-resources.js PLAYER_ID COINS LIVES [REQUEST_ID]');
  }
  console.log('Request ID:',requestId);
  const response=await fetch(`http://127.0.0.1:${process.env.PORT||8085}/api/v1/admin/players/${encodeURIComponent(player)}/grant-resources`,{
    method:'POST',redirect:'error',
    headers:{'Content-Type':'application/json','X-Admin-Key':process.env.ADMIN_API_KEY},
    body:JSON.stringify({coins:Number(coins),lives:Number(lives),requestId}),
  });
  const result=await response.json();
  if(!response.ok)throw new Error(result.error||String(response.status));
  console.log(result.wallet);
}
run().catch(error=>{console.error(error.message);process.exitCode=1;});
