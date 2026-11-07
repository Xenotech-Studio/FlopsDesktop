// Diagnostic webpack loader, used only by this fixture. Keep counters out of
// product nodes and count the actual memoized component's render invocation.
module.exports=function(source){
  const marker="if (process.env.NODE_ENV !== 'production') countScrollNodeRender();";
  if(!source.includes(marker))throw Error('EditableNode instrumentation marker changed');
  return source.replace(marker,'window.__perfCountNode?.();\n    '+marker);
};
