/* Winter quests: reuse the existing PIN-protected progress RPCs. No new public tables. */
(function () {
  'use strict';
  const PREFIX='winter-2026/';
  const config=window.MQ_CONFIG||{};
  let db;
  function client(){
    if(!config.supabaseUrl||!config.supabaseKey||!window.supabase) throw new Error('Online progress is unavailable.');
    return db||=window.supabase.createClient(config.supabaseUrl,config.supabaseKey,{auth:{persistSession:false,autoRefreshToken:false,detectSessionInUrl:false,storageKey:'mq-winter-ephemeral'}});
  }
  async function rpc(name,args){
    const {data,error}=await client().rpc(name,args);
    if(error)throw new Error(error.message||'Connection failed.');
    return data;
  }
  function read(k,fallback){try{return JSON.parse(localStorage.getItem(k))??fallback}catch{return fallback}}
  function write(k,value){try{localStorage.setItem(k,JSON.stringify(value));return true}catch{return false}}
  const savedProfile=()=>read('mq_me',null);
  function storeProfile(s,pin){
    const profile={id:s.id,name:s.name,course:s.course,current_unit:s.current_unit,pin:String(pin)};
    write('mq_me',profile);return profile;
  }
  async function cached(){
    const s=savedProfile();
    if(!s?.id||!s.pin)return null;
    const verified=await rpc('student_info',{sid:s.id,p:String(s.pin)});
    return verified?.id===s.id?storeProfile(verified,s.pin):null;
  }
  async function login(pin){
    const p=String(pin).trim();if(!/^\d{4,8}$/.test(p))throw new Error('Enter your 4–8 digit code.');
    const s=await rpc('login_by_pin',{p});
    if(!s?.id)throw new Error('Wrong code. Please try again.');
    return storeProfile(s,p);
  }
  const getRows=async profile=>(await rpc('get_progress',{sid:profile.id,p:profile.pin})||[]).filter(r=>r.key?.startsWith(PREFIX));
  function create({profile,snapshot,notify}){
    const sessionId=crypto.randomUUID?.()||Date.now().toString(36)+'-'+Math.random().toString(36).slice(2);
    const outKey='mq_winter_outbox_'+profile.id, queue=read(outKey,{})||{};
    const sessions={};let current=null,lastTick=Date.now(),lastTouch=lastTick,visible=!document.hidden,busy=false,timer=null,closed=false,retryTimer=null,storageFailed=false;
    const emit=(type)=>notify?.(type);
    function make(qid){
      return sessions[qid]||=( {id:qid,key:PREFIX+qid+'/'+sessionId,startedAt:new Date().toISOString(),activeMs:0,attempts:0,errors:0,roomStats:{},mistakes:[],rev:0} );
    }
    function tick(){
      const now=Date.now();
      if(current&&visible){const delta=Math.max(0,Math.min(now,lastTouch+120000)-lastTick);make(current).activeMs+=delta;}
      lastTick=now;
    }
    function persist(){if(!write(outKey,queue)){storageFailed=true;emit('offline')}}
    function enqueue(qid){
      const session=make(qid),snap=snapshot(qid);
      if(!snap)return;
      const completed=snap.rooms.reduce((n,r)=>n+r.completed,0),total=snap.rooms.reduce((n,r)=>n+r.total,0),roomStars=snap.rooms.filter(r=>r.completed===r.total).length;
      const rec={key:session.key,stars:roomStars===snap.rooms.length?1:0,correct:completed,total,mistakes:session.mistakes.slice(-30),plays:1,updated_at:new Date().toISOString(),data:{version:1,questId:qid,startedAt:session.startedAt,activeSeconds:Math.floor(session.activeMs/1000),attempts:session.attempts,errors:session.errors,roomStats:session.roomStats,snapshot:snap}};
      // clone the payload: later attempts must not mutate a row already in flight
      const payload=JSON.parse(JSON.stringify(rec));queue[session.key]={rev:++session.rev,rec:payload};persist();emit('saving');
    }
    async function flush(){
      if(busy||closed||!Object.keys(queue).length)return;
      busy=true;
      try{
        for(const [k,item] of Object.entries(queue)){
          if(closed)break;
          if(!k.startsWith(PREFIX)||!item?.rec||item.rec.key!==k)continue;
          await rpc('save_progress',{sid:profile.id,p:profile.pin,rec:item.rec});
          if(queue[k]?.rev===item.rev){delete queue[k];persist();}
        }
        if(!closed)emit(Object.keys(queue).length?'saving':'saved');
      }catch(e){if(!closed)emit(/wrong student code|too many|log in again/i.test(e.message)?'auth':'offline')}
      finally{busy=false;if(!closed&&Object.keys(queue).length&&timer===null){clearTimeout(retryTimer);retryTimer=setTimeout(()=>{retryTimer=null;flush()},15000)}}
    }
    function schedule(){clearTimeout(timer);timer=setTimeout(()=>{timer=null;flush()},300)}
    function enter(qid){
      if(closed)return;
      tick();
      if(current!==qid){
        if(current)enqueue(current);
        current=qid;lastTouch=Date.now();enqueue(qid);schedule();
      }
    }
    function capture(qid){if(closed)return;enter(qid);tick();lastTouch=Date.now();enqueue(qid);schedule()}
    function answer(qid,roomId,correct,prompt){
      if(closed)return;enter(qid);tick();lastTouch=Date.now();
      const session=make(qid),room=session.roomStats[roomId]||=( {attempts:0,errors:0} );
      session.attempts++;room.attempts++;
      if(!correct){session.errors++;room.errors++;if(prompt)session.mistakes.push(String(prompt).slice(0,180));}
      enqueue(qid);schedule();
    }
    function interaction(){if(!closed){tick();lastTouch=Date.now()}}
    function onVisibility(){tick();visible=!document.hidden;if(current){enqueue(current);flush()}}
    function onLeave(){tick();if(current)enqueue(current);flush()}
    function onOnline(){flush()}
    document.addEventListener('visibilitychange',onVisibility);
    window.addEventListener('pagehide',onLeave);
    window.addEventListener('online',onOnline);
    const periodic=setInterval(()=>{if(closed)return;const before=current?make(current).activeMs:0;tick();if(current&&make(current).activeMs>before)enqueue(current);flush()},15000);
    // Keep unsent data for a later visit under the same verified profile.
    flush();
    function stop(){
      tick();if(current)enqueue(current);flush();
      closed=true;clearTimeout(timer);clearTimeout(retryTimer);clearInterval(periodic);
      document.removeEventListener('visibilitychange',onVisibility);window.removeEventListener('pagehide',onLeave);window.removeEventListener('online',onOnline);
    }
    return {enter,capture,answer,interaction,stop};
  }
  window.MQWinter={cached,login,getRows,create,configured:()=>!!(config.supabaseUrl&&config.supabaseKey&&window.supabase)};
})();
