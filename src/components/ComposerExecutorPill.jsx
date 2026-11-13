import React from "react";
import BackgroundTasksPill from "../flops-chat-ui/BackgroundTasksPill.jsx";
import ExecutorTaskDetailModal from "./ExecutorTaskDetailModal.jsx";
export default function ComposerExecutorPill(props) {
  return <BackgroundTasksPill {...props} DetailModal={ExecutorTaskDetailModal} />;
}
