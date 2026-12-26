# The board. Build from the top of the repo: docker build -f deploy/Dockerfile -t fuseboard-board .
FROM golang:1.25 AS build
WORKDIR /src
COPY board/ .
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /fuseboard-board ./cmd/fuseboard-board
RUN mkdir /data

FROM gcr.io/distroless/static-debian12:nonroot
COPY --from=build /fuseboard-board /fuseboard-board
COPY --from=build --chown=nonroot:nonroot /data /data
ENV FUSEBOARD_LISTEN=0.0.0.0:4100 FUSEBOARD_DATA=/data FUSEBOARD_TOKENS=/etc/fuseboard/tokens.json
EXPOSE 4100
VOLUME /data
HEALTHCHECK --interval=30s --timeout=4s CMD ["/fuseboard-board", "check"]
ENTRYPOINT ["/fuseboard-board"]
