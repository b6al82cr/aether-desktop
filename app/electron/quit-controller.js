'use strict';

// A stalled shell helper must not hold the transparent desktop windows open.
// All quit entry points share one cleanup operation and one fixed deadline.
function createQuitController({prepare,restore,finish,log=()=>{},timeoutMs=2000}){
  let pending=null;
  return function requestQuit(){
    if(pending) return pending;
    pending=new Promise(resolve=>{
      let finished=false;
      const complete=reason=>{
        if(finished) return;
        finished=true;clearTimeout(timer);
        log(`quit cleanup ${reason}`);
        resolve(reason);
        finish();
      };
      const timer=setTimeout(()=>complete('deadline'),timeoutMs);
      Promise.resolve().then(prepare).then(restore).then(
        ()=>complete('complete'),
        error=>{log(`quit cleanup error: ${String(error?.message||error)}`);complete('failed');}
      );
    });
    return pending;
  };
}

module.exports={createQuitController};
