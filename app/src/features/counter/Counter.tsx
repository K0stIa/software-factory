import { useState } from "react";
import { formatCount } from "../../shared/format";

export function Counter() {
  const [count, setCount] = useState(0);
  return (
    <button type="button" onClick={() => setCount(count + 1)}>
      {formatCount(count)}
    </button>
  );
}
