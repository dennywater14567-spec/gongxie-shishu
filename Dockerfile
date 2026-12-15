FROM node:20-alpine
WORKDIR /app
COPY server.js package.json ./
COPY docs ./docs
ENV DATA_DIR=/data
VOLUME /data
EXPOSE 3000
CMD ["node", "server.js"]
