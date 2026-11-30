import React from 'react';
import './ReplyRecommendations.css';

export default function ReplyRecommendations({ options, onSelect, selected }) {
  if (!options?.length) return null;
  return (
    <div className="reply-recommendations" role="group" aria-label="推荐回复">
      {options.map(option => (
        <button
          className="reply-recommendations__option"
          key={option}
          type="button"
          aria-pressed={selected === option}
          onMouseDown={event => event.preventDefault()}
          onClick={() => onSelect(option)}
        >
          {option}
        </button>
      ))}
    </div>
  );
}
