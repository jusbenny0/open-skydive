import {test} from 'node:test'
import assert from 'node:assert/strict'
import {createMcpServer} from '../desktop/mcp.mjs'
const frame={width:200,height:200,pixels:Buffer.alloc(160000)}
const png='data:image/png;base64,AAAA'
test('opt-in unchanged observation returns no image and reusable OCR delta',async()=>{
 let calls=0
 const server=createMcpServer({bridge:null,capture:async()=>png,ocr:{scan:async()=>{calls++;return[{text:'button',x:500,y:500,width:80,height:30}]}},deltaCodec:{decode:async()=>frame,encode:()=>png}})
 const first=await server.runTool('skydive_observe',{include_ocr:true,frame_delta:true})
 assert.equal(first.content[0].type,'image')
 const meta=JSON.parse(first.content.at(-1).text)
 assert.equal(meta.frame_delta.kind,'full')
 const second=await server.runTool('skydive_observe',{include_ocr:true,frame_delta:true,base_frame_ids:[meta.frame_delta.frameId]})
 assert.equal(second.content.length,1);assert.equal(JSON.parse(second.content[0].text).frame_delta.kind,'unchanged')
 assert.equal(calls,1)
})
test('bridge observation never enables delta without stable share scope',async()=>{
 const server=createMcpServer({bridge:{observe:async()=>png},ocr:{scan:async()=>[]},deltaCodec:{decode:async()=>{throw Error('must not decode')},encode:()=>png}})
 const result=await server.runTool('skydive_observe',{include_ocr:true,frame_delta:true})
 assert.equal(result.content[0].type,'image')
 assert.equal(JSON.parse(result.content.at(-1).text).frame_delta,undefined)
})

test('larger encoded patch returns independent full JPEG without unnecessary region OCR and preserves next base',async()=>{
 const initial={width:400,height:400,pixels:Buffer.alloc(640000)}
 const changed={...initial,pixels:Buffer.from(initial.pixels)}
 changed.pixels[(125*400+125)*4]=255
 const jpeg='data:image/jpeg;base64,'+'A'.repeat(400)
 const largePatch='data:image/png;base64,'+'A'.repeat(2000)
 let captured=0, scans=0, scanInputs=[]
 const server=createMcpServer({bridge:null,capture:async()=>jpeg,ocr:{scan:async image=>{scans++;scanInputs.push(image);return[]}},deltaCodec:{
  decode:async()=>++captured===1?initial:changed,encode:()=>largePatch
 }})
 const first=await server.runTool('skydive_observe',{include_ocr:true,frame_delta:true})
 const a=JSON.parse(first.content.at(-1).text).frame_delta
 const second=await server.runTool('skydive_observe',{include_ocr:true,frame_delta:true,base_frame_ids:[a.frameId]})
 const b=JSON.parse(second.content.at(-1).text)
 assert.equal(b.frame_delta.kind,'full')
 assert.equal(b.frame_delta.reason,'payload-cost')
 assert.equal(b.frame_delta.ocrMode,'full')
 assert.equal(b.frame_delta.baseFrameId,undefined)
 assert.deepEqual(b.frame_delta.rects,[])
 assert.equal(second.content[0].mimeType,'image/jpeg')
 assert.equal(second.content[0].data,'A'.repeat(400))
 assert.equal(b.frame_delta.scannedPixels,160000)
 assert.deepEqual(b.ocr,[])
 const third=await server.runTool('skydive_observe',{include_ocr:true,frame_delta:true,base_frame_ids:[b.frame_delta.frameId]})
 const c=JSON.parse(third.content.at(-1).text).frame_delta
 assert.equal(c.kind,'unchanged')
 assert.equal(c.baseFrameId,b.frame_delta.frameId)
 assert.equal(scans,2)
 assert.deepEqual(scanInputs,[jpeg,jpeg])
})
test('small encoded patch stays delta and describes acknowledged base',async()=>{
 const initial={width:400,height:400,pixels:Buffer.alloc(640000)}
 const changed={...initial,pixels:Buffer.from(initial.pixels)}
 changed.pixels[(125*400+125)*4]=255
 const jpeg='data:image/jpeg;base64,'+'A'.repeat(4000)
 const patch='data:image/png;base64,'+'A'.repeat(40)
 let captured=0, encodes=0
 const server=createMcpServer({bridge:null,capture:async()=>jpeg,ocr:{scan:async()=>[]},deltaCodec:{
  decode:async()=>++captured===1?initial:changed,encode:()=>{encodes++;return patch}
 }})
 const first=await server.runTool('skydive_observe',{include_ocr:true,frame_delta:true})
 const a=JSON.parse(first.content.at(-1).text).frame_delta
 const second=await server.runTool('skydive_observe',{include_ocr:true,frame_delta:true,base_frame_ids:[a.frameId]})
 const b=JSON.parse(second.content.at(-1).text).frame_delta
 assert.equal(b.kind,'delta')
 assert.equal(encodes,1)
 assert.equal(b.ocrMode,'region')
 assert.equal(b.baseFrameId,a.frameId)
 assert.equal(second.content[0].mimeType,'image/png')
 assert.ok(Buffer.byteLength(JSON.stringify(second))<Buffer.byteLength(JSON.stringify(first)))
})

test('old clients retain the exact original shape without decoding', async () => {
 const server=createMcpServer({bridge:null,capture:async()=>png,ocr:{scan:async()=>[]},deltaCodec:{decode:async()=>{throw Error('must not decode')}}})
 for(const args of [{include_ocr:true},{include_ocr:true,frame_delta:false}]){
  const result=await server.runTool('skydive_observe',args)
  assert.deepEqual(result.content[0],{type:'image',mimeType:'image/png',data:'AAAA'})
  const meta=JSON.parse(result.content[1].text)
  assert.equal(meta.source,'native')
  assert.equal(meta.captureScope,'full-screen')
  assert.equal(meta.mimeType,'image/png')
  assert.deepEqual(meta.ocr,[])
  assert.equal(meta.frame_delta,undefined)
  assert.equal(meta.privacy.scope.mode,'standalone-cli')
  assert.equal(meta.privacy.scope.guiPolicyEnforced,false)
 }
})
test('decode failure falls back to the original full result', async () => {
 const server=createMcpServer({bridge:null,capture:async()=>png,ocr:{scan:async()=>[]},deltaCodec:{decode:async()=>{throw Error('missing optional local codec')}}})
 const result=await server.runTool('skydive_observe',{include_ocr:true,frame_delta:true})
 assert.equal(result.content[0].type,'image')
 assert.equal(JSON.parse(result.content.at(-1).text).frame_delta,undefined)
})
test('language changes and stop invalidate previously acknowledged frames',async()=>{
 const server=createMcpServer({bridge:null,capture:async()=>png,ocr:{scan:async()=>[]},deltaCodec:{decode:async()=>frame,encode:()=>png}})
 const observe=async args=>JSON.parse((await server.runTool('skydive_observe',{include_ocr:true,frame_delta:true,...args})).content.at(-1).text).frame_delta
 const a=await observe({ocr_lang:'eng'})
 const b=await observe({ocr_lang:'deu',base_frame_ids:[a.frameId]})
 assert.equal(b.kind,'full')
 await server.runTool('skydive_stop')
 assert.equal((await observe({ocr_lang:'deu',base_frame_ids:[b.frameId]})).kind,'full')
})
test('cancelled delta does not publish or cache a stale frame',async()=>{
 let block=false,entered,release
 const ready=new Promise(resolve=>{entered=resolve})
 const slow=new Promise(resolve=>{release=resolve})
 const server=createMcpServer({bridge:null,capture:async()=>png,ocr:{scan:async()=>{if(block){entered();await slow}return[]}},deltaCodec:{decode:async()=>frame,encode:()=>png}})
 const first=await server.runTool('skydive_observe',{include_ocr:true,frame_delta:true})
 const id=JSON.parse(first.content.at(-1).text).frame_delta.frameId
 block=true
 const ctl=new AbortController()
 const pending=server.runTool('skydive_observe',{include_ocr:true,frame_delta:true},ctl.signal)
 await ready;ctl.abort(Error('fixture cancelled'));release()
 await assert.rejects(pending,/fixture cancelled/)
 block=false
 const next=await server.runTool('skydive_observe',{include_ocr:true,frame_delta:true,base_frame_ids:[id]})
 assert.equal(JSON.parse(next.content.at(-1).text).frame_delta.kind,'full')
})
test('overlapping full observe invalidates an in-flight delta context',async()=>{
 let block=false,entered,release
 const ready=new Promise(resolve=>{entered=resolve})
 const slow=new Promise(resolve=>{release=resolve})
 const server=createMcpServer({bridge:null,capture:async()=>png,ocr:{scan:async()=>{if(block){block=false;entered();await slow}return[]}},deltaCodec:{decode:async()=>frame,encode:()=>png}})
 const first=await server.runTool('skydive_observe',{include_ocr:true,frame_delta:true})
 const id=JSON.parse(first.content.at(-1).text).frame_delta.frameId
 block=true
 const pending=server.runTool('skydive_observe',{include_ocr:true,frame_delta:true})
 await ready
 const classic=await server.runTool('skydive_observe',{include_ocr:true})
 assert.equal(JSON.parse(classic.content.at(-1).text).frame_delta,undefined)
 release()
 assert.equal(JSON.parse((await pending).content.at(-1).text).frame_delta,undefined)
 const next=await server.runTool('skydive_observe',{include_ocr:true,frame_delta:true,base_frame_ids:[id]})
 assert.equal(JSON.parse(next.content.at(-1).text).frame_delta.kind,'full')
})

test('a supplied image never enters standalone history and invalidates prior ACK', async()=>{
 const server=createMcpServer({bridge:null,capture:async()=>png,ocr:{scan:async()=>[]},deltaCodec:{decode:async()=>frame,encode:()=>png}})
 const first=await server.runTool('skydive_observe',{include_ocr:true,frame_delta:true})
 const old=JSON.parse(first.content.at(-1).text).frame_delta.frameId
 const supplied=await server.runTool('skydive_observe',{include_ocr:true,frame_delta:true,image_url:png,base_frame_ids:[old]})
 const meta=JSON.parse(supplied.content.at(-1).text)
 assert.equal(meta.source,'input')
 assert.equal(meta.frame_delta,undefined)
 const next=await server.runTool('skydive_observe',{include_ocr:true,frame_delta:true,base_frame_ids:[old]})
 assert.equal(JSON.parse(next.content.at(-1).text).frame_delta.kind,'full')
})

test('patch over the upstream 10 MiB image limit falls back and invalidates ACK', async()=>{
 const a={width:400,height:400,pixels:Buffer.alloc(640000)}
 const b={...a,pixels:Buffer.from(a.pixels)}
 b.pixels[(125*400+125)*4]=255
 let current=a, scans=0
 const tooLarge='data:image/png;base64,'+'A'.repeat(14*1024*1024+4)
 const server=createMcpServer({bridge:null,capture:async()=>png,ocr:{scan:async img=>{assert.equal(img,png);scans++;return[]}},deltaCodec:{decode:async()=>current,encode:()=>tooLarge}})
 const opts={include_ocr:true,frame_delta:true}
 const first=await server.runTool('skydive_observe',opts)
 const old=JSON.parse(first.content.at(-1).text).frame_delta.frameId
 current=b
 const second=await server.runTool('skydive_observe',{...opts,base_frame_ids:[old]})
 assert.equal(JSON.parse(second.content.at(-1).text).frame_delta,undefined)
 assert.equal(second.content[0].data,'AAAA')
 assert.equal(scans,2)
 const third=await server.runTool('skydive_observe',{...opts,base_frame_ids:[old]})
 assert.equal(JSON.parse(third.content.at(-1).text).frame_delta.kind,'full')
})
