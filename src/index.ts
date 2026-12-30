/** Entry point. Replace with the real implementation. */
export interface GreetingOptions {
  name: string;
}

export function greet({ name }: GreetingOptions): string {
  return `Hello, ${name}!`;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  console.log(greet({ name: 'cookella' }));
}
