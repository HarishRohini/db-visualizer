import { useState } from 'react';

/** Code to run somewhere else, with a copy button. */
export function CopyBox({ text }: { text: string }) {
  const [copied, setCopied] = useState('');
  return (
    <div className="copy">
      <pre tabIndex={0}>{text}</pre>
      <button
        onClick={() =>
          navigator.clipboard?.writeText(text).then(
            () => setCopied(text),
            () => setCopied(''),
          )
        }
      >
        {copied === text ? 'Copied' : 'Copy'}
      </button>
    </div>
  );
}
