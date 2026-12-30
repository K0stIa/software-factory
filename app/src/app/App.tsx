import { Counter } from "../features/counter/Counter";
import { Greeting } from "../features/greeting/Greeting";

export function App() {
  return (
    <main>
      <Greeting name="factory" />
      <Counter />
    </main>
  );
}
