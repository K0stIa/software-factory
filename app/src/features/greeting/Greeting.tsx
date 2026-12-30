import { capitalize } from "../../shared/format";

export function Greeting({ name }: { name: string }) {
  return <h1>Hello, {capitalize(name)}</h1>;
}
