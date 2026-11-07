import React,{Profiler,useState,useEffect} from 'react';
import ChatMessageList from '../../src/flops-chat-ui/ChatMessageList.jsx';
const paragraph=i=>`## 测试段落 ${i}\n\n这是可重复的流式渲染负载，包含 **加粗文字**、行内代码 \`value\` 和普通中文。画布应当仍然及时响应输入。这里不包含用户数据。\n\n`;
const history=Array.from({length:30},(_,i)=>({role:i%2?'assistant':'user',content:paragraph(i)}));
export default function StreamFixture(){
  const [state,setState]=useState({enabled:false,text:''});
  window.__perfSetStream=(enabled,real=false)=>setState({enabled,real,text:real?'':Array.from({length:60},(_,i)=>paragraph(i)).join('')});
  useEffect(()=>{
    if(!state.enabled)return;
    if(state.real){
      let pending='',frame=null;
      const off=window.scrollPerf.onToken(text=>{pending+=text;if(frame===null)frame=requestAnimationFrame(()=>{frame=null;const text=pending;pending='';setState(s=>({...s,text:s.text+text}));});});
      return()=>{off();if(frame!==null)cancelAnimationFrame(frame);};
    }
    let n=60;
    const timer=setInterval(()=>setState(s=>({...s,text:s.text+paragraph(n++)})),50);
    return()=>clearInterval(timer);
  },[state.enabled,state.real]);
  return <div className="nowheel" style={{position:'fixed',right:0,top:0,width:420,height:'100vh',overflow:'auto',zIndex:100000,background:'white'}}>
    <Profiler id="ChatMessageList" onRender={window.__perfComponentCommit}>
      <ChatMessageList messages={history} loading={state.enabled} streamingText={state.text}/>
    </Profiler></div>;
}
