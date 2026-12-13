FROM node:22-alpine
WORKDIR /app
COPY package.json ./
COPY src ./src
ENV NODE_ENV=production HOST=0.0.0.0 POLARIS_DATA=/data
VOLUME /data
EXPOSE 4900
CMD ["node", "src/index.js"]
