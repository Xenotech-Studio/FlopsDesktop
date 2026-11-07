import React,{Profiler} from 'react';
import Original from '../../node_modules/react-markdown/index.js';
export default function MeasuredReactMarkdown(props){return <Profiler id="ReactMarkdown" onRender={window.__perfComponentCommit}><Original {...props}/></Profiler>;}
