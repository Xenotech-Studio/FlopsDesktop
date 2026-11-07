import React,{Profiler} from 'react';
import Original from '../../src/flops-chat-ui/MarkdownContent.jsx?unprofiled';
export default function MeasuredMarkdown(props){return <Profiler id="MarkdownContent" onRender={window.__perfComponentCommit}><Original {...props}/></Profiler>;}
