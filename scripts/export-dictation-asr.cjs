// No playback or network: export the actual per-segment PCM for ASR A/B replay.
// Usage: node scripts/export-dictation-asr.cjs <dir with first.wav, second.wav, before.js>
const fs=require('node:fs'),path=require('node:path'),{fixture}=require('./fixtures/dictation-session.cjs');
if (!process.argv[2]) throw Error('Expected evidence directory');
const dir=path.resolve(process.argv[2]);
function read(file){const b=fs.readFileSync(file);for(let p=12;p+8<=b.length;){const n=b.readUInt32LE(p+4);if(b.toString('ascii',p,p+4)==='data'){const out=new Float32Array(n/2);for(let i=0;i<out.length;i++)out[i]=b.readInt16LE(p+8+2*i)/32768;return out;}p+=8+n+(n%2);}throw Error('no data');}
function wav(b,file){const h=Buffer.alloc(44);h.write('RIFF');h.writeUInt32LE(b.length+36,4);h.write('WAVEfmt ',8);h.writeUInt32LE(16,16);h.writeUInt16LE(1,20);h.writeUInt16LE(1,22);h.writeUInt32LE(16000,24);h.writeUInt32LE(32000,28);h.writeUInt16LE(2,32);h.writeUInt16LE(16,34);h.write('data',36);h.writeUInt32LE(b.length,40);fs.writeFileSync(file,Buffer.concat([h,b]));}
(async()=>{const summary=[];for(const ref of ['before','after','0.4.2']){
 const source=ref==='before'?fs.readFileSync(dir+'/before.js','utf8'):ref==='0.4.2'?require('child_process').execFileSync('git',['show','0.4.2:src/utils/voiceDictation.js'],{encoding:'utf8'}):undefined;
 const f=fixture({source});await f.session.start();f.feed(read(dir+'/first.wav'));f.sockets[0].ready();f.tone(1600,0);
 const phase=f.session._leg;f.feed(read(dir+'/second.wav'));f.tone(1600,0);f.sockets[0].finish('first');
 if(f.sockets[1])f.sockets[1].ready();await f.session.stop();
 f.sockets.forEach((s,i)=>wav(s.pcm(),`${dir}/${ref}-${i}.wav`));
 summary.push({ref,phase,sockets:f.sockets.length,seconds:f.sockets.map(s=>s.pcm().length/32000),secondInputSeconds:read(dir+'/second.wav').length/16000,errors:f.errors});f.session.cancel();
 }fs.writeFileSync(dir+'/export.json',JSON.stringify(summary,null,2));console.log(summary);})();
