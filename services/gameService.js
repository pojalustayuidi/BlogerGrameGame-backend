'use strict';
const {tokenHash}=require('../lib/guestTokens');
const {applyEvent,syncWallet,walletDTO}=require('./economyService');
const {RULES,costsLifeOnWrongLetter,triesRemaining}=require('../lib/economyRules');
const {splitQuote,cleanLetter,levelCipher,chooseGivens,renderLayout,isSolved,publicLevel}=require('../lib/puzzleText');
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const BAD=(status,code)=>Object.assign(new Error(code),{status,code});
function isId(v){return typeof v==='string'&&UUID.test(v);}
function makeGameService(pool,{allowDraftPreview=false}={}){
  const preview=allowDraftPreview===true;
  const visibility=preview?"(l.is_published AND q.status='published' OR (NOT l.is_published AND q.status='draft'))":"(l.is_published AND q.status='published')";
  async function authenticate(rawToken){
    const r=await pool.query(`SELECT player_id FROM guest_sessions WHERE access_token_hash=$1
      AND revoked_at IS NULL AND access_expires_at>NOW()`,[tokenHash(rawToken)]);
    return r.rowCount?r.rows[0].player_id:null;
  }
  async function categories(){
    const r=await pool.query(`SELECT c.slug,c.title,COUNT(q.id)::int AS levels FROM categories c
      LEFT JOIN levels l ON l.category_slug=c.slug
      LEFT JOIN quotes q ON q.id=l.quote_id AND ${visibility.replace(/l\.is_published/g,'l.is_published').replace(/q\.status/g,'q.status')}
      WHERE c.is_active=TRUE GROUP BY c.slug,c.title,c.sort_order ORDER BY c.sort_order`);
    // Count actual available levels; JOIN above does not filter l if q invisible.
    return r.rows.map(({slug,title,levels})=>({slug,title,levels}));
  }
  async function listLevels(playerId,category){
    if(category!==undefined&&!['streamers','bloggers','tiktokers'].includes(category))throw BAD(400,'INVALID_CATEGORY');
    const r=await pool.query(`SELECT l.id,l.category_slug,l.level_number,q.difficulty,
      char_length(regexp_replace(upper(q.quote_text),'[^А-ЯЁ]','','g'))::int AS letter_count,
      (NOT l.is_published)::boolean AS is_preview,
      (lp.player_id IS NOT NULL) AS completed,lp.best_stars
      FROM levels l JOIN quotes q ON q.id=l.quote_id
      JOIN categories c ON c.slug=l.category_slug
      LEFT JOIN level_progress lp ON lp.level_id=l.id AND lp.player_id=$1
      WHERE c.is_active=TRUE AND ${visibility} AND ($2::text IS NULL OR l.category_slug=$2)
      ORDER BY c.sort_order,l.level_number LIMIT 250`,[playerId,category||null]);
    return r.rows.map(publicLevel);
  }
  async function loadLevel(client,levelId){
    const r=await client.query(`SELECT l.*,q.quote_text,q.creator_id,q.difficulty,q.status AS quote_status,
      q.source_id,c.is_active
      FROM levels l JOIN quotes q ON q.id=l.quote_id JOIN categories c ON c.slug=l.category_slug
      WHERE l.id=$1 AND ${visibility} AND c.is_active=TRUE`,[levelId]);
    return r.rows[0]||null;
  }
  async function getAttemptRow(client,playerId,attemptId,lock=false){
    const r=await client.query(`SELECT a.id,a.player_id,a.level_id,a.cipher_map,a.status,a.mistakes,
      a.started_at,a.completed_at,a.last_checked_at,a.awaiting_continue,a.paid_round,q.quote_text,q.creator_id,
      q.source_id,l.category_slug,l.level_number,l.reward_coins
      FROM puzzle_attempts a JOIN levels l ON l.id=a.level_id
      JOIN quotes q ON q.id=l.quote_id JOIN categories c ON c.slug=l.category_slug
      WHERE a.id=$1 AND a.player_id=$2 AND c.is_active=TRUE AND ${visibility} ${lock?'FOR UPDATE OF a':''}`,[attemptId,playerId]);
    if(!r.rowCount)throw BAD(404,'ATTEMPT_NOT_FOUND');
    return r.rows[0];
  }
  async function attemptPayload(client,row){
    const [cells,notes,bonus]=await Promise.all([
      client.query(`SELECT c.cell_position,c.cipher_number,c.given_letter,c.entered_letter,
        (hr.attempt_id IS NOT NULL) AS hinted FROM puzzle_cells c
        LEFT JOIN puzzle_hint_reveals hr ON hr.attempt_id=c.attempt_id AND hr.cell_position=c.cell_position
        WHERE c.attempt_id=$1 ORDER BY c.cell_position`,[row.id]),
      client.query('SELECT cipher_number,candidate_letter,comment FROM puzzle_notes WHERE attempt_id=$1 ORDER BY cipher_number',[row.id]),
      client.query('SELECT result,guessed_creator_id,reward_coins FROM bonus_answers WHERE attempt_id=$1',[row.id])
    ]);
    const response={id:row.id,levelId:row.level_id,category:row.category_slug,levelNumber:row.level_number,
      status:row.status,mistakes:row.mistakes,triesRemaining:row.awaiting_continue?0:triesRemaining(Number(row.mistakes)),
      paidRound:row.paid_round,
      triesPerLife:RULES.wrongLettersPerLife,startedAt:row.started_at,completedAt:row.completed_at,
      layout:renderLayout(row.quote_text,cells.rows),notes:notes.rows.map(x=>({number:x.cipher_number,letter:x.candidate_letter,comment:x.comment})),
      bonusAnswered:bonus.rowCount>0};
    if(row.status==='solved'){
      if(!bonus.rowCount){response.bonusOptions=await bonusChoices(client,row);}
      else response.reveal=await reveal(client,row,bonus.rows[0]);
    }
    return response;
  }
  async function getAttempt(playerId,attemptId){
    if(!isId(attemptId))throw BAD(400,'INVALID_ATTEMPT_ID');
    const client=await pool.connect();
    try {const row=await getAttemptRow(client,playerId,attemptId);return attemptPayload(client,row);}finally{client.release();}
  }
  async function createAttempt(playerId,levelId){
    if(!isId(levelId))throw BAD(400,'INVALID_LEVEL_ID');
    const client=await pool.connect();let tx=false;
    try{
      await client.query('BEGIN');tx=true;
      // Serialize starts by the same user, preventing duplicate active attempts.
      const player=await client.query('SELECT id FROM players WHERE id=$1 FOR UPDATE',[playerId]);
      if(!player.rowCount)throw BAD(401,'UNAUTHORIZED');
      const level=await loadLevel(client,levelId);
      if(!level)throw BAD(404,'LEVEL_NOT_FOUND');
      const resumable=await client.query(`SELECT id FROM puzzle_attempts a
        WHERE player_id=$1 AND level_id=$2 AND (status='in_progress' OR
          (status='solved' AND NOT EXISTS(SELECT 1 FROM bonus_answers b WHERE b.attempt_id=a.id)))
        ORDER BY attempt_number DESC LIMIT 1`,[playerId,levelId]);
      if(resumable.rowCount){
        const row=await getAttemptRow(client,playerId,resumable.rows[0].id);
        const response=await attemptPayload(client,row);
        await client.query('COMMIT');tx=false;
        return {created:false,attempt:response};
      }
      if((await syncWallet(client,playerId)).lives===0)throw BAD(409,'NO_LIVES');
      const progress=await client.query(`SELECT 1 FROM level_progress WHERE player_id=$1 AND level_id=$2`,[playerId,levelId]);
      const replay=progress.rowCount>0;
      const {chars,cipherMap,rankGiven}=levelCipher(level.quote_text,level.category_slug,
        Number(level.level_number),'prufani-level-cipher-v1');
      const max=await client.query('SELECT COALESCE(MAX(attempt_number),0)+1 AS n FROM puzzle_attempts WHERE player_id=$1 AND level_id=$2',[playerId,levelId]);
      const attempt=await client.query(`INSERT INTO puzzle_attempts(player_id,level_id,attempt_number,cipher_map,paid_round)
        VALUES($1,$2,$3,$4::jsonb,$5) RETURNING id`,[playerId,levelId,Number(max.rows[0].n),JSON.stringify(cipherMap),replay]);
      const id=attempt.rows[0].id;
      if(replay){
        await applyEvent(client,playerId,{key:`replay:${id}`,type:'level_replay',lives:-1,
          details:{attemptId:id,levelId}});
      }
      const given=chooseGivens(chars,cipherMap,level.initial_reveal_count,rankGiven);
      for(const [position,ch] of chars.entries()){
        if(cipherMap[ch]===undefined)continue;
        await client.query(`INSERT INTO puzzle_cells(attempt_id,cell_position,cipher_number,given_letter)
          VALUES($1,$2,$3,$4)`,[id,position,cipherMap[ch],given.get(position)||null]);
      }
      const row=await getAttemptRow(client,playerId,id);
      const response=await attemptPayload(client,row);
      await client.query('COMMIT');tx=false;
      return {created:true,attempt:response};
    }catch(e){if(tx)await client.query('ROLLBACK').catch(()=>{});throw e;}finally{client.release();}
  }
  // Locked attempt + locked wallet + one transaction: no double life loss or reward.
  async function finishIfComplete(client,playerId,row){
    const cells=await client.query('SELECT cell_position,given_letter,entered_letter FROM puzzle_cells WHERE attempt_id=$1',[row.id]);
    if(!isSolved(row.quote_text,cells.rows))return {solved:false};
    await client.query("UPDATE puzzle_attempts SET status='solved',completed_at=NOW() WHERE id=$1",[row.id]);
    const hints=await client.query('SELECT 1 FROM puzzle_hint_reveals WHERE attempt_id=$1 LIMIT 1',[row.id]);
    const flawless=Number(row.mistakes)===0&&!hints.rowCount;
    const stars=hints.rowCount?1:flawless?3:2;
    const previous=await client.query(`SELECT best_stars FROM level_progress
      WHERE player_id=$1 AND level_id=$2 FOR UPDATE`,[playerId,row.level_id]);
    await client.query(`INSERT INTO level_progress(player_id,level_id,completed_attempt_id,best_mistakes,best_stars)
      VALUES($1,$2,$3,$4,$5) ON CONFLICT(player_id,level_id) DO UPDATE SET
      best_stars=GREATEST(level_progress.best_stars,EXCLUDED.best_stars),
      best_mistakes=LEAST(level_progress.best_mistakes,EXCLUDED.best_mistakes)`,
      [playerId,row.level_id,row.id,row.mistakes,stars]);
    let rewardCoins=0,wallet=null;
    if(!previous.rowCount){
      const paid=await applyEvent(client,playerId,{key:`level:${row.level_id}`,type:'level_reward',
        coins:Number(row.reward_coins),details:{levelId:row.level_id,attemptId:row.id}});
      rewardCoins=paid.coinsDelta??0;wallet=paid.wallet;
    }
    if(stars>=2&&Number(previous.rows[0]?.best_stars??0)<2){
      const paid=await applyEvent(client,playerId,{key:`star-two:${row.level_id}`,type:'star_reward',
        coins:5,details:{levelId:row.level_id,attemptId:row.id,stars:2}});
      rewardCoins+=paid.coinsDelta??0;wallet=paid.wallet;
    }
    if(flawless&&Number(previous.rows[0]?.best_stars??0)<3){
      const paid=await applyEvent(client,playerId,{key:`flawless:${row.level_id}`,type:'flawless_reward',
        coins:RULES.flawless,details:{levelId:row.level_id,attemptId:row.id}});
      rewardCoins+=paid.coinsDelta??0;wallet=paid.wallet;
    }
    return {solved:true,rewardCoins,flawless,bonusOptions:await bonusChoices(client,row),wallet};
  }
  // Every third wrong letter pauses the attempt with its field intact.
  // Each requestId is a durable replay key; changing its input is a conflict.
  async function editCell(playerId,attemptId,position,value,requestId){
    if(!isId(attemptId)||!Number.isInteger(position)||position<0||position>499)throw BAD(400,'INVALID_CELL');
    const letter=cleanLetter(value);
    if(!letter||!isId(requestId))throw BAD(400,'INVALID_LETTER_REQUEST');
    const client=await pool.connect();let tx=false;
    try{
      await client.query('BEGIN');tx=true;
      const row=await getAttemptRow(client,playerId,attemptId,true);
      const previous=await client.query(`SELECT cell_position,candidate_letter,response FROM puzzle_letter_requests
        WHERE attempt_id=$1 AND request_id=$2`,[attemptId,requestId]);
      if(previous.rowCount){
        const old=previous.rows[0];
        if(Number(old.cell_position)!==position||old.candidate_letter!==letter)throw BAD(409,'REQUEST_ID_CONFLICT');
        await client.query('COMMIT');tx=false;
        return {...old.response,replayed:true};
      }
      if(row.status!=='in_progress')throw BAD(409,'ATTEMPT_NOT_ACTIVE');
      if(row.awaiting_continue)throw BAD(409,'ROUND_PAUSED');
      const cell=await client.query(`SELECT c.cipher_number,c.given_letter,c.entered_letter,
        (hr.attempt_id IS NOT NULL) AS hinted FROM puzzle_cells c
        LEFT JOIN puzzle_hint_reveals hr ON hr.attempt_id=c.attempt_id AND hr.cell_position=c.cell_position
        WHERE c.attempt_id=$1 AND c.cell_position=$2`,[attemptId,position]);
      if(!cell.rowCount)throw BAD(404,'CELL_NOT_FOUND');
      const data=cell.rows[0];
      if(data.given_letter!==null||data.hinted)throw BAD(409,'CELL_LOCKED');
      const correct=splitQuote(row.quote_text)[position];
      if(!cleanLetter(correct))throw BAD(400,'INVALID_CELL');
      if(data.entered_letter===correct)throw BAD(409,'CELL_ALREADY_CORRECT');
      const w=await syncWallet(client,playerId);
      if(w.lives===0&&!row.paid_round)throw BAD(409,'NO_LIVES');
      let result;
      if(letter!==correct){
        const mistakes=Number(row.mistakes)+1;
        const paused=costsLifeOnWrongLetter(mistakes);
        await client.query('UPDATE puzzle_attempts SET mistakes=$2,awaiting_continue=$3 WHERE id=$1',
          [attemptId,mistakes,paused]);
        result={correct:false,position,mistakes,triesRemaining:paused?0:triesRemaining(mistakes),
          lostLife:false,locked:paused,wallet:walletDTO(w)};
      }else{
        const updated=await client.query(`UPDATE puzzle_cells SET entered_letter=$3
          WHERE attempt_id=$1 AND cell_position=$2 RETURNING cipher_number,entered_letter`,
          [attemptId,position,letter]);
        const finished=await finishIfComplete(client,playerId,row);
        result={correct:true,position,cell:{position,number:Number(updated.rows[0].cipher_number),
          letter:updated.rows[0].entered_letter,hinted:false},mistakes:Number(row.mistakes),
          triesRemaining:triesRemaining(Number(row.mistakes)),...finished};
      }
      await client.query(`INSERT INTO puzzle_letter_requests
        (attempt_id,request_id,cell_position,candidate_letter,response) VALUES($1,$2,$3,$4,$5::jsonb)`,
        [attemptId,requestId,position,letter,JSON.stringify(result)]);
      await client.query('COMMIT');tx=false;
      return result;
    }catch(e){if(tx)await client.query('ROLLBACK').catch(()=>{});throw e;}finally{client.release();}
  }
  async function editNote(playerId,attemptId,number,letterValue,comment){
    if(!isId(attemptId)||!Number.isInteger(number)||number<1||number>33||
       !(letterValue===null||cleanLetter(letterValue))||typeof comment!=='string'||comment.length>200)throw BAD(400,'INVALID_NOTE');
    const letter=letterValue===null?null:cleanLetter(letterValue);
    const client=await pool.connect();let tx=false;
    try {
      await client.query('BEGIN');tx=true;
      const row=await getAttemptRow(client,playerId,attemptId,true);
      if(row.status!=='in_progress')throw BAD(409,'ATTEMPT_NOT_ACTIVE');
      if(row.awaiting_continue)throw BAD(409,'ROUND_PAUSED');
      const exists=await client.query('SELECT 1 FROM puzzle_cells WHERE attempt_id=$1 AND cipher_number=$2 LIMIT 1',[attemptId,number]);
      if(!exists.rowCount)throw BAD(404,'CIPHER_NUMBER_NOT_IN_PUZZLE');
      const note=await client.query(`INSERT INTO puzzle_notes(attempt_id,cipher_number,candidate_letter,comment)
        VALUES($1,$2,$3,$4) ON CONFLICT(attempt_id,cipher_number)
        DO UPDATE SET candidate_letter=EXCLUDED.candidate_letter,comment=EXCLUDED.comment,updated_at=NOW()
        RETURNING cipher_number,candidate_letter,comment`,[attemptId,number,letter,comment]);
      await client.query('COMMIT');tx=false;
      return {number:Number(note.rows[0].cipher_number),letter:note.rows[0].candidate_letter,comment:note.rows[0].comment};
    }catch(e){if(tx)await client.query('ROLLBACK').catch(()=>{});throw e;}finally{client.release();}
  }
  async function bonusChoices(client,row){
    const choices=await client.query(`SELECT cr.id,cr.display_name FROM creators cr
      LEFT JOIN creator_categories cc ON cc.creator_id=cr.id AND cc.category_slug=$2
      WHERE cr.id<>$1 ORDER BY (cc.creator_id IS NULL), md5(cr.id::text || $3::text) LIMIT 3`,
      [row.creator_id,row.category_slug,row.id]);
    const real=await client.query('SELECT id,display_name FROM creators WHERE id=$1',[row.creator_id]);
    const all=[...choices.rows,...real.rows].map(({id,display_name})=>({id,name:display_name}));
    // Deterministic shuffle by saved attempt ID (options stable across GET calls).
    return all.sort((a,b)=>{const s=require('node:crypto').createHash;return s('sha256').update(row.id+a.id).digest('hex').localeCompare(s('sha256').update(row.id+b.id).digest('hex'));});
  }
  async function reveal(client,row,bonus){
    const q=await client.query(`SELECT cr.display_name,ms.source_url,ms.verification_status,ms.rights_status
      FROM creators cr LEFT JOIN quotes qt ON qt.creator_id=cr.id AND qt.id=(SELECT quote_id FROM levels WHERE id=$2)
      LEFT JOIN media_sources ms ON ms.id=qt.source_id WHERE cr.id=$1`,[row.creator_id,row.level_id]);
    return {quote:row.quote_text,creator:q.rows[0]?.display_name||null,
      sourceUrl:q.rows[0]?.source_url||null,sourceVerified:q.rows[0]?.verification_status==='verified',
      mediaRights:q.rows[0]?.rights_status||'unknown',bonusResult:bonus.result,bonusCoins:Number(bonus.reward_coins??0)};
  }
  async function answerBonus(playerId,attemptId,guessedCreatorId){
    if(!isId(attemptId)||!(guessedCreatorId===null||isId(guessedCreatorId)))throw BAD(400,'INVALID_BONUS_ANSWER');
    const client=await pool.connect();let tx=false;
    try{
      await client.query('BEGIN');tx=true;
      const row=await getAttemptRow(client,playerId,attemptId,true);
      if(row.status!=='solved')throw BAD(409,'BONUS_LOCKED');
      const existing=await client.query('SELECT 1 FROM bonus_answers WHERE attempt_id=$1',[attemptId]);
      if(existing.rowCount)throw BAD(409,'BONUS_ALREADY_ANSWERED');
      const opts=await bonusChoices(client,row);
      if(guessedCreatorId!==null&&!opts.some(o=>o.id===guessedCreatorId))throw BAD(400,'INVALID_BONUS_CHOICE');
      const result=guessedCreatorId===null?'skipped':guessedCreatorId===row.creator_id?'correct':'incorrect';
      let rewardCoins=0,wallet=null;
      if(result==='correct'){
        const paidBefore=await client.query(`SELECT 1 FROM bonus_answers b JOIN puzzle_attempts a ON a.id=b.attempt_id
          WHERE a.player_id=$1 AND a.level_id=$2 AND b.reward_coins>0 LIMIT 1`,[playerId,row.level_id]);
        const first=await client.query(`SELECT 1 FROM level_progress WHERE
          player_id=$1 AND level_id=$2 AND completed_attempt_id=$3`,[playerId,row.level_id,attemptId]);
        if(first.rowCount&&!paidBefore.rowCount){
          const paid=await applyEvent(client,playerId,{key:`bonus-level:${row.level_id}`,type:'bonus_reward',
            coins:RULES.bonusCorrect,details:{attemptId,levelId:row.level_id}});
          rewardCoins=paid.coinsDelta??0;wallet=paid.wallet;
        }
      }
      await client.query(`INSERT INTO bonus_answers(attempt_id,guessed_creator_id,result,reward_coins)
        VALUES($1,$2,$3,$4)`,[attemptId,guessedCreatorId,result,rewardCoins]);
      const answer=await reveal(client,row,{result,reward_coins:rewardCoins});
      await client.query('COMMIT');tx=false;
      return {result,reveal:answer,rewardCoins,wallet};
    }catch(e){if(tx)await client.query('ROLLBACK').catch(()=>{});throw e;}finally{client.release();}
  }
  async function abandonAttempt(playerId,attemptId){
    if(!isId(attemptId))throw BAD(400,'INVALID_ATTEMPT_ID');
    const client=await pool.connect();let tx=false;
    try{
      await client.query('BEGIN');tx=true;
      const row=await getAttemptRow(client,playerId,attemptId,true);
      if(row.status==='solved')throw BAD(409,'ATTEMPT_NOT_ACTIVE');
      let wallet=walletDTO(await syncWallet(client,playerId));
      const charged=row.status==='in_progress'&&!row.awaiting_continue&&
        Number(row.mistakes)%RULES.wrongLettersPerLife>0&&wallet.lives>0;
      if(charged){
        const paid=await applyEvent(client,playerId,{key:`exit:${attemptId}`,
          type:'wrong_letter',lives:-1,details:{attemptId,reason:'exit_after_error'}});
        wallet=paid.wallet;
      }
      if(row.status==='in_progress'){
        await client.query("UPDATE puzzle_attempts SET status='abandoned' WHERE id=$1",[attemptId]);
      }
      await client.query('COMMIT');tx=false;
      return {abandoned:true,charged,wallet};
    }catch(e){if(tx)await client.query('ROLLBACK').catch(()=>{});throw e;}finally{client.release();}
  }
  async function continueAttempt(playerId,attemptId,mistakes){
    if(!isId(attemptId)||!Number.isInteger(mistakes)||mistakes<=0){
      throw BAD(400,'INVALID_CONTINUE_REQUEST');
    }
    const client=await pool.connect();let tx=false;
    try{
      await client.query('BEGIN');tx=true;
      const row=await getAttemptRow(client,playerId,attemptId,true);
      if(row.status!=='in_progress'||Number(row.mistakes)!==mistakes)throw BAD(409,'ROUND_CHANGED');
      let wallet=walletDTO(await syncWallet(client,playerId));
      if(row.awaiting_continue){
        if(!wallet.lives)throw BAD(409,'NO_LIVES');
        const paid=await applyEvent(client,playerId,{key:`continue:${attemptId}:${mistakes}`,
          type:'round_continue',lives:-1,details:{attemptId,mistakes}});
        wallet=paid.wallet;
        await client.query('UPDATE puzzle_attempts SET awaiting_continue=FALSE,paid_round=TRUE WHERE id=$1',[attemptId]);
        row.awaiting_continue=false;
        row.paid_round=true;
      }
      const attempt=await attemptPayload(client,row);
      await client.query('COMMIT');tx=false;
      return {attempt,wallet};
    }catch(e){if(tx)await client.query('ROLLBACK').catch(()=>{});throw e;}finally{client.release();}
  }
  async function revealHint(playerId,attemptId,position){
    if(!isId(attemptId)||!Number.isInteger(position)||position<0||position>499)throw BAD(400,'INVALID_HINT_TARGET');
    const client=await pool.connect();let tx=false;
    try{
      await client.query('BEGIN');tx=true;
      const row=await getAttemptRow(client,playerId,attemptId,true);
      if(row.status!=='in_progress')throw BAD(409,'ATTEMPT_NOT_ACTIVE');
      if(row.awaiting_continue)throw BAD(409,'ROUND_PAUSED');
      const cell=await client.query(`SELECT c.cipher_number,c.given_letter,c.entered_letter,
        hr.revealed_letter FROM puzzle_cells c
        LEFT JOIN puzzle_hint_reveals hr ON hr.attempt_id=c.attempt_id AND hr.cell_position=c.cell_position
        WHERE c.attempt_id=$1 AND c.cell_position=$2`,[attemptId,position]);
      if(!cell.rowCount)throw BAD(404,'CELL_NOT_FOUND');
      const data=cell.rows[0];
      if(data.given_letter!==null)throw BAD(409,'CELL_ALREADY_GIVEN');
      if(data.revealed_letter!==null){
        await client.query('COMMIT');tx=false;
        return {applied:false,cell:{position,number:Number(data.cipher_number),letter:data.revealed_letter,hinted:true}};
      }
      const correct=splitQuote(row.quote_text)[position];
      if(!cleanLetter(correct))throw BAD(400,'INVALID_HINT_TARGET');
      if(data.entered_letter===correct)throw BAD(409,'CELL_ALREADY_CORRECT');
      const w=await syncWallet(client,playerId);
      if(w.lives===0&&!row.paid_round)throw BAD(409,'NO_LIVES');
      const payment=await applyEvent(client,playerId,{key:`hint:${attemptId}:${position}`,type:'hint_reveal',
        hints:-1,details:{attemptId,position}});
      await client.query('UPDATE puzzle_cells SET entered_letter=$3 WHERE attempt_id=$1 AND cell_position=$2',
        [attemptId,position,correct]);
      await client.query(`INSERT INTO puzzle_hint_reveals(attempt_id,cell_position,revealed_letter) VALUES($1,$2,$3)`,
        [attemptId,position,correct]);
      const finished=await finishIfComplete(client,playerId,row);
      await client.query('COMMIT');tx=false;
      return {applied:true,cell:{position,number:Number(data.cipher_number),letter:correct,hinted:true},
        ...finished,wallet:finished.wallet||payment.wallet};
    }catch(e){if(tx)await client.query('ROLLBACK').catch(()=>{});throw e;}finally{client.release();}
  }
  return {authenticate,categories,listLevels,createAttempt,getAttempt,editCell,editNote,answerBonus,revealHint,abandonAttempt,continueAttempt};
}
module.exports={makeGameService,BAD,isId};
