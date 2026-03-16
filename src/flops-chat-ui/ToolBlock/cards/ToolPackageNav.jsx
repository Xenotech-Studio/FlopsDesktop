import React from "react";
import { getToolPackageNavLabel } from "../utils.js";

export default function ToolPackageNav({ block, cardKey }) {
  return (
    <div key={cardKey} className="tool-package-nav-line">
      {getToolPackageNavLabel(block.tool_name, block.arguments)}
    </div>
  );
}
