import React from 'react';
import BookmarkIcon from './BookmarkIcon';

export default function BookmarkFolderIcon({ folder, items }) {
  const children = items.filter(item => item.parentFolderId === folder.id).slice(0, 9);
  return <span className="cbchrome-folder-icon" aria-label={`${folder.name} 文件夹`}>
    {Array.from({ length: 9 }, (_, index) => <span className="cbchrome-folder-cell" key={index}>
      {children[index] && (children[index].type === 'folder' ? <span>{children[index].name.charAt(0)}</span> : <BookmarkIcon url={children[index].url} iconUrl={children[index].iconUrl} />)}
    </span>)}
  </span>;
}
