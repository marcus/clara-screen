// Read one guest frame in memory. Never write recognized text to disk.
import Foundation
import Vision

let data = FileHandle.standardInput.readDataToEndOfFile()
let request = VNRecognizeTextRequest()
request.usesLanguageCorrection = false
try VNImageRequestHandler(data: data).perform([request])
struct Line: Encodable {
    let text: String
    let x, y: Double
}
let lines = (request.results ?? []).compactMap { observation -> Line? in
    guard let text = observation.topCandidates(1).first?.string else { return nil }
    let box = observation.boundingBox
    return Line(text: text, x: box.midX, y: 1 - box.midY)
}
FileHandle.standardOutput.write(try JSONEncoder().encode(lines))
