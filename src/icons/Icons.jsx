/**
 * FlopsDesktop 图标桩：供 flowdoc-editor-core 的 Element 等组件使用。
 * 从 lucide-react 重新导出，保持与 FlowDoc 宿主兼容的接口（size, className）。
 */
import React from 'react'
import {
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
export const ListOrdered = withProps(LucideListOrdered)
export const List = withProps(LucideList)
export const GripVertical = withProps(LucideGripVertical)
export const ChevronRight = withProps(LucideChevronRight)
export const Trash2 = withProps(LucideTrash2)
export const Link = withProps(LucideLink)
