export interface User { id: number }
type Id = string;
enum Color { Red }
export abstract class Repo<T> {
  abstract find(id: Id): T | null;
  count(): number { return 0; }
}
export const load = async (id: string): Promise<User> => {
  return { id: 1 };
};
