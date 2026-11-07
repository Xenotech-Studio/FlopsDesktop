// Diagnostic webpack loader, used only by this fixture. Keep counters out of
// product nodes and count the actual memoized component's render invocation.
module.exports=function(source){
  const marker='const zoom = useStore((s) => s.transform[2]);';
  if(!source.includes(marker))throw Error('EditableNode instrumentation marker changed');
  return source.replace(marker,'window.__perfCountNode?.();\n    '+marker);
};
