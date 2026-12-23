import 'package:video_player/video_player.dart';

bool localFileExistsSync(String path) => false;

VideoPlayerController createLocalFileVideoController(String path) {
  return VideoPlayerController.networkUrl(Uri.parse(path));
}
