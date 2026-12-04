// AppMain.swift
// Standalone app entry point. Loads `machine.json` from the bundle and hands it to the
// app-agnostic RootView. When you embed these sources into an existing Xcode app target,
// drop this file (or remove its `@main`) so your own App type drives RootView instead.
import SwiftUI
import MiraKit

@main
struct AppMain: App {
    private let runner: Runner?
    private let failure: String?

    init() {
        do {
            runner = Runner(try Machine.load())
            failure = nil
        } catch {
            runner = nil
            failure = "\(error)"
        }
    }

    var body: some Scene {
        WindowGroup {
            if let runner {
                RootView(runner: runner)
            } else {
                MissingMachine(message: failure ?? "unknown error")
            }
        }
    }
}

/// Shown when the shell runs before a machine has been added to the bundle.
private struct MissingMachine: View {
    let message: String
    var body: some View {
        VStack(spacing: 10) {
            Image(systemName: "cube.box.unfilled")
                .font(.largeTitle)
                .foregroundColor(.secondary)
            Text("No machine loaded").font(.headline)
            Text("Add machine.json to Copy Bundle Resources.")
                .font(.subheadline)
                .foregroundColor(.secondary)
            Text(message).font(.caption2).foregroundColor(.red).padding(.top, 4)
        }
        .multilineTextAlignment(.center)
        .padding()
    }
}
