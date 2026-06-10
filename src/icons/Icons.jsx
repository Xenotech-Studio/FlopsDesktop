/**
 * FlopsDesktop 图标桩：供 flowdoc-editor-core 的 Element 等组件使用。
 * 从 lucide-react 重新导出，保持与 FlowDoc 宿主兼容的接口（size, className）。
 */
import React from 'react'
import {
  Heading as LucideHeading,
  Heading1 as LucideHeading1,
  Heading2 as LucideHeading2,
  Heading3 as LucideHeading3,
  Heading4 as LucideHeading4,
  Heading5 as LucideHeading5,
  Heading6 as LucideHeading6,
  Type as LucideType,
  Code as LucideCode,
  Quote as LucideQuote,
  Image as LucideImage,
  Table as LucideTable,
  Crop as LucideCrop,
  ListOrdered as LucideListOrdered,
  List as LucideList,
  GripVertical as LucideGripVertical,
  ChevronRight as LucideChevronRight,
  Trash2 as LucideTrash2,
  Link as LucideLink,
} from 'lucide-react'

const withProps = (Icon, defaultSize = 14) =>
  ({ size = defaultSize, className, ...rest }) =>
    <Icon size={size} className={className} {...rest} />

export const Heading = withProps(LucideHeading)
export const Heading1 = withProps(LucideHeading1)
export const Heading2 = withProps(LucideHeading2)
export const Heading3 = withProps(LucideHeading3)
export const Heading4 = withProps(LucideHeading4)
export const Heading5 = withProps(LucideHeading5)
export const Heading6 = withProps(LucideHeading6)
export const Type = withProps(LucideType)
export const Code = withProps(LucideCode)
export const Quote = withProps(LucideQuote)
export const Image = withProps(LucideImage)
export const Table = withProps(LucideTable)
export const Crop = withProps(LucideCrop)
export const ListOrdered = withProps(LucideListOrdered)
export const List = withProps(LucideList)
export const GripVertical = withProps(LucideGripVertical)
export const ChevronRight = withProps(LucideChevronRight)
export const Trash2 = withProps(LucideTrash2)
export const Link = withProps(LucideLink)

/** FlowDoc 文档树图标（与 FlopsWeb `Icons.jsx` 同源），供 Cowriter 目录栏区分有无子文档。 */
const TreeDocIcon = ({ size = 24, className, children }) => (
  <svg
    xmlns="http://www.w3.org/2000/svg"
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
    className={className}
  >
    {children}
  </svg>
)

export const FlowDocTreeFileText = ({ size = 14, className }) => (
  <TreeDocIcon size={size} className={className}>
    <path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z" />
    <path d="M14 2v4a2 2 0 0 0 2 2h4" />
    <path d="M10 9H8" />
    <path d="M16 13H8" />
    <path d="M16 17H8" />
  </TreeDocIcon>
)

export const FlowDocTreeFileWithChildren = ({ size = 14, className }) => (
  <svg
    xmlns="http://www.w3.org/2000/svg"
    width={size}
    height={size}
    viewBox="0 0 24 28"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
    className={className}
  >
    <path d="M14 2H5a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z" />
    <path d="M13 2v4a2 2 0 0 0 2 2h4" />
    <path d="M9 9H7" />
    <path d="M15 13H7" />
    <path d="M15 17H7" />
    <path d="M23 7v17a2 2 0 0 1 -2 2H6" />
  </svg>
)

export const FlowDocTreeFileWithChildrenOpened = ({ size = 14, className }) => (
  <svg
    xmlns="http://www.w3.org/2000/svg"
    width={size}
    height={size}
    viewBox="0 0 26 28"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
    className={className}
  >
    <path d="M14 2H5a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z" />
    <path d="M13 2v4a2 2 0 0 0 2 2h4" />
    <path d="M9 9H7" />
    <path d="M15 13H7" />
    <path d="M15 17H7" />
    <path d="M 23 9.25 l 3 3 l -2.5 12 a 2 2 0 0 1 -2 2 l -10 -1.5" />
  </svg>
)
