export type Link = {
  id: number;
  url: string;
  title: string;
};

export type PublicUser = {
  id: number;
  email: string;
};

export type UserRecord = {
  id: number;
  email: string;
  passwordHash: string;
};
