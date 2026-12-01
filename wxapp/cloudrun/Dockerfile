FROM node:20-alpine
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev --registry=https://registry.npmmirror.com
COPY . .
EXPOSE 80
CMD ["node", "src/index.js"]
