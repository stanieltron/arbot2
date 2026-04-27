import fs from "fs";

export const log = (text) => {
  fs.appendFile("log.csv", `${text}\r\n`, (error) => {
    if (error) {
      throw error;
    }
  });
};
