// Package web holds the page people use to look at a board and flip its switches.
package web

import "embed"

// Files is served as it is.
//
//go:embed index.html app.js board.js board.css report.html
var Files embed.FS
